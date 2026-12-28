//! A script reads how the page looks, and has to have the answer before it goes on. In a browser the page is laid out in
//! the same thread. Here the view is another process, which speaks to this thread. So the thread waits, and serves the
//! view's own messages meanwhile. What the player does, timers and frames stay in the queue: a script never runs inside
//! another one.
use super::{Cell, Ctx, Duration, Hud, Inbox, Instant, Rc, RefCell, Result, Value};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::WindowsAndMessaging::{
    DispatchMessageW, FindWindowExW, GetWindowThreadProcessId, HWND_MESSAGE, MSG, MsgWaitForMultipleObjects, PM_REMOVE, PeekMessageW,
    QS_POSTMESSAGE, QS_SENDMESSAGE, QS_TIMER, QUEUE_STATUS_FLAGS, TranslateMessage,
};
use windows::core::w;

/// An answer takes about half a millisecond. A view that has not answered after this long is stuck, or gone.
const LIMIT: Duration = Duration::from_secs(2);
/// It has to be loaded from the start, perhaps right after the system.
const LOAD_LIMIT: Duration = Duration::from_secs(10);

/// The windows by which the view speaks to this thread.
#[derive(Default)]
pub(super) struct Line {
    windows: RefCell<Vec<HWND>>,
    /// The question it has not answered in time. Until it does nothing waits for it.
    late: Cell<Option<u32>>,
}

impl Line {
    fn find(&self) {
        let mut found = self.windows.borrow_mut();
        found.clear();
        let mut last = None;
        // SAFETY: only looks at the windows there are. One that is gone meanwhile ends the search.
        unsafe {
            while let Ok(next) = FindWindowExW(Some(HWND_MESSAGE), last, w!("Chrome_MessageWindow"), None) {
                if GetWindowThreadProcessId(next, None) == GetCurrentThreadId() {
                    found.push(next);
                }
                last = Some(next);
            }
        }
    }

    /// Serves the view until something is there, or the time is over.
    fn serve<T>(&self, limit: Duration, mut there: impl FnMut() -> Option<T>) -> Option<T> {
        let end = Instant::now() + limit;
        loop {
            if let Some(got) = there() {
                return Some(got);
            }
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return None;
            }
            if self.windows.borrow().is_empty() {
                self.find();
            }
            let mut served = false;
            for &window in self.windows.borrow().iter() {
                let mut message = MSG::default();
                // SAFETY: a message of this thread, taken from its queue and handed on as every loop does.
                unsafe {
                    if PeekMessageW(&mut message, Some(window), 0, 0, PM_REMOVE).as_bool() {
                        let _ = TranslateMessage(&message);
                        DispatchMessageW(&message);
                        served = true;
                    }
                }
            }
            if !served {
                // SAFETY: waits for no handle, only for new messages.
                unsafe {
                    MsgWaitForMultipleObjects(
                        None,
                        false,
                        left.as_millis().clamp(1, 50) as u32,
                        QUEUE_STATUS_FLAGS(QS_POSTMESSAGE.0 | QS_SENDMESSAGE.0 | QS_TIMER.0),
                    );
                }
            }
        }
    }
}

impl Hud {
    /// Lets the scripts of a page ask the view, and wait for it.
    pub(in super::super) fn install(self: &Rc<Self>, c: Ctx, sys: Value) {
        let hud = self.clone();
        sys.set(c, "hudOpen", c.function(move |c, _, _| {
            // (One attempt is enough. If the view comes later, the event loop hears of it.)
            Ok(c.bool(hud.line.late.get().is_none() && hud.wait_until_ready(c, sys).unwrap_or_else(|e| {
                eprintln!("[hybrid] DOM overlay: {e}");
                hud.line.late.set(Some(0));
                false
            })))
        }));
        let hud = self.clone();
        sys.set(c, "hudSend", c.function(move |c, _, args| {
            let Some(view) = hud.view().filter(|_| hud.active()) else { return Ok(c.undefined()) };
            let message = args.first().map(|text| text.to_string(c)).unwrap_or_default();
            if let Err(e) = hud.send(&view, &message) {
                eprintln!("[hybrid] DOM overlay: {e}");
                return Ok(c.undefined());
            }
            let Some(turn) = args.get(1).map(|turn| turn.to_num(c) as u32) else { return Ok(c.undefined()) };
            Ok(hud.answer(turn).map_or(c.undefined(), |text| c.str(&text)))
        }));
    }

    /// Whether the view is ready. It is opened if there is none.
    fn wait_until_ready(&self, c: Ctx, sys: Value) -> Result<bool> {
        if self.active() {
            // (The page is a new one, and has not heard that it is.)
            return Ok(true);
        }
        if self.view().is_none() {
            self.open(c, sys)?;
        }
        if self.line.serve(LOAD_LIMIT, || self.inbox.take_ready()).is_none() {
            return Err("the system's view does not load".into());
        }
        self.ready()?;
        Ok(true)
    }

    pub(super) fn forget_answers(&self) {
        self.inbox.answer.take();
        self.line.late.set(None);
    }

    fn answer(&self, turn: u32) -> Option<String> {
        if let Some(late) = self.line.late.get() {
            self.inbox.answer.borrow_mut().take_if(|(of, _)| *of >= late)?;
            self.line.late.set(None);
        }
        let got = self.line.serve(LIMIT, || self.inbox.answer.borrow_mut().take_if(|(of, _)| *of == turn));
        if got.is_none() {
            eprintln!("[hybrid] the DOM overlay does not answer");
            self.line.late.set(Some(turn));
            self.line.windows.take();
        }
        got.map(|(_, text)| text)
    }
}

impl Inbox {
    /// Whether the view has said that it is ready. What came before that is of another page.
    fn take_ready(&self) -> Option<()> {
        let mut events = self.events.borrow_mut();
        let at = events.iter().position(|event| event.contains(r#""type":"hud-ready""#))?;
        events.drain(..=at);
        Some(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_is_kept_apart_from_what_the_player_does() {
        let inbox = Inbox::default();
        for message in [r#"{"type":"pointer"}"#, "=3 [1,2]", r#"{"type":"hud-ready"}"#, "=4 [\"= 5\"]", r#"{"type":"key"}"#] {
            inbox.receive(message.into());
        }
        // (Only the last question is still waited for.)
        assert_eq!(inbox.answer.take(), Some((4, "[\"= 5\"]".into())));
        assert_eq!(inbox.take_ready(), Some(()));
        assert_eq!(inbox.take_ready(), None);
        // (The press was still on the page before.)
        assert_eq!(*inbox.events.borrow(), [r#"{"type":"key"}"#]);
    }

    /// Timers and messages of others stay in the queue while a script waits.
    #[test]
    fn what_is_not_from_the_view_does_not_keep_the_thread_busy() {
        use windows::Win32::Foundation::{LPARAM, WPARAM};
        use windows::Win32::UI::WindowsAndMessaging::{CreateWindowExW, DestroyWindow, KillTimer, PostMessageW, PostThreadMessageW, SetTimer, WINDOW_EX_STYLE, WINDOW_STYLE, WM_APP};
        let window = || unsafe { CreateWindowExW(WINDOW_EX_STYLE(0), w!("STATIC"), None, WINDOW_STYLE(0), 0, 0, 0, 0, Some(HWND_MESSAGE), None, None, None) }.unwrap();
        let (view, other) = (window(), window());
        let line = Line::default();
        line.windows.borrow_mut().push(view);
        let timer = unsafe { SetTimer(None, 0, 10, None) };
        unsafe {
            SetTimer(Some(other), 1, 10, None);
            PostMessageW(Some(other), WM_APP, WPARAM(0), LPARAM(0)).unwrap();
            PostThreadMessageW(GetCurrentThreadId(), WM_APP, WPARAM(0), LPARAM(0)).unwrap();
        }
        let mut turns = 0;
        assert_eq!(line.serve(Duration::from_millis(400), || { turns += 1; None::<()> }), None);
        unsafe {
            let _ = KillTimer(None, timer);
            DestroyWindow(view).unwrap();
            DestroyWindow(other).unwrap();
        }
        assert!(turns < 100, "{turns} turns in 400 ms");
    }

    #[test]
    fn a_view_that_says_nothing_is_not_waited_for_longer_than_the_limit() {
        let start = Instant::now();
        assert_eq!(Line::default().serve(Duration::from_millis(30), || None::<()>), None);
        assert!((30..1_000).contains(&start.elapsed().as_millis()));
        assert_eq!(Line::default().serve(Duration::ZERO, || Some(1)), Some(1));
    }
}
