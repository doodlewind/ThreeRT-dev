// Keys as a web page names them.
import AppKit

/// macOS virtual key codes → DOM KeyboardEvent.code.
enum Keys {
    static let code: [UInt16: String] = {
        var m: [UInt16: String] = [:]
        let letters: [(UInt16, String)] = [(0, "A"), (11, "B"), (8, "C"), (2, "D"), (14, "E"), (3, "F"), (5, "G"), (4, "H"), (34, "I"), (38, "J"), (40, "K"), (37, "L"), (46, "M"),
                                           (45, "N"), (31, "O"), (35, "P"), (12, "Q"), (15, "R"), (1, "S"), (17, "T"), (32, "U"), (9, "V"), (13, "W"), (7, "X"), (16, "Y"), (6, "Z")]
        for (k, l) in letters { m[k] = "Key" + l }
        let digits: [(UInt16, String)] = [(29, "0"), (18, "1"), (19, "2"), (20, "3"), (21, "4"), (23, "5"), (22, "6"), (26, "7"), (28, "8"), (25, "9")]
        for (k, d) in digits { m[k] = "Digit" + d }
        let pad: [(UInt16, String)] = [(82, "0"), (83, "1"), (84, "2"), (85, "3"), (86, "4"), (87, "5"), (88, "6"), (89, "7"), (91, "8"), (92, "9"),
                                       (65, "Decimal"), (67, "Multiply"), (69, "Add"), (75, "Divide"), (76, "Enter"), (78, "Subtract"), (81, "Equal")]
        for (k, d) in pad { m[k] = "Numpad" + d }
        let fn: [(UInt16, Int)] = [(122, 1), (120, 2), (99, 3), (118, 4), (96, 5), (97, 6), (98, 7), (100, 8), (101, 9), (109, 10), (103, 11), (111, 12)]
        for (k, n) in fn { m[k] = "F\(n)" }
        let rest: [(UInt16, String)] = [
            (36, "Enter"), (48, "Tab"), (49, "Space"), (51, "Backspace"), (53, "Escape"), (117, "Delete"),
            (115, "Home"), (119, "End"), (116, "PageUp"), (121, "PageDown"),
            (123, "ArrowLeft"), (124, "ArrowRight"), (125, "ArrowDown"), (126, "ArrowUp"),
            (24, "Equal"), (27, "Minus"), (30, "BracketRight"), (33, "BracketLeft"), (39, "Quote"), (41, "Semicolon"),
            (42, "Backslash"), (43, "Comma"), (44, "Slash"), (47, "Period"), (50, "Backquote"),
            (56, "ShiftLeft"), (60, "ShiftRight"), (59, "ControlLeft"), (62, "ControlRight"),
            (58, "AltLeft"), (61, "AltRight"), (55, "MetaLeft"), (54, "MetaRight"), (57, "CapsLock"),
        ]
        for (k, c) in rest { m[k] = c }
        return m
    }()

    static let modifier: [UInt16: NSEvent.ModifierFlags] = [56: .shift, 60: .shift, 59: .control, 62: .control, 58: .option, 61: .option, 55: .command, 54: .command, 57: .capsLock]

    static func mods(_ flags: NSEvent.ModifierFlags) -> Int {
        (flags.contains(.shift) ? 1 : 0) | (flags.contains(.control) ? 2 : 0) | (flags.contains(.option) ? 4 : 0) | (flags.contains(.command) ? 8 : 0)
    }

    static let names: [String: String] = [
        "Enter": "Enter", "NumpadEnter": "Enter", "Tab": "Tab", "Space": " ", "Backspace": "Backspace", "Escape": "Escape", "Delete": "Delete",
        "Home": "Home", "End": "End", "PageUp": "PageUp", "PageDown": "PageDown",
        "ArrowLeft": "ArrowLeft", "ArrowRight": "ArrowRight", "ArrowDown": "ArrowDown", "ArrowUp": "ArrowUp",
        "ShiftLeft": "Shift", "ShiftRight": "Shift", "ControlLeft": "Control", "ControlRight": "Control",
        "AltLeft": "Alt", "AltRight": "Alt", "MetaLeft": "Meta", "MetaRight": "Meta", "CapsLock": "CapsLock",
    ]

    /// KeyboardEvent.key: the character typed, or the key's name.
    static func key(_ event: NSEvent) -> String {
        guard let code = code[event.keyCode] else { return "Unidentified" }
        if let name = names[code] { return name }
        if code.hasPrefix("F"), code.count <= 3, Int(code.dropFirst()) != nil { return code }
        let typed = event.modifierFlags.contains(.option) ? event.charactersIgnoringModifiers : event.characters
        guard let typed, !typed.isEmpty, typed.unicodeScalars.allSatisfy({ $0.value >= 0x20 && !(0xF700...0xF8FF).contains($0.value) }) else { return "Unidentified" }
        return typed
    }
}
