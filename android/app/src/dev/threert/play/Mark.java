package dev.threert.play;

import android.graphics.*;

/**
 * The ThreeRT mark as it plays at the end of threert.dev: the mesh triangle,
 * the path of light inside it with a glint running round, and every turn the
 * path sliding a third of the way round the mesh (for a moment the path is the
 * mesh), leaving afterimages that catch up when it stops. The default splash
 * while a game starts. The shape and the timing are MarkShape's (brand/mark.ts).
 */
final class Mark {
    private static final float TURN_MS = MarkShape.TURN_MS, LAG = MarkShape.LAG, PULSE_MS = 2400, REST = .25f;
    private static final int GHOSTS = MarkShape.GHOSTS;

    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path mesh = new Path(), path = new Path();
    private final PathMeasure measure = new PathMeasure();
    private final Shader light = new LinearGradient(MarkShape.PATH[0], MarkShape.PATH[1], MarkShape.PATH[2], MarkShape.PATH[3],
        new int[]{MarkShape.EMBER, MarkShape.TUNGSTEN, MarkShape.FILAMENT}, new float[]{0, .5f, 1}, Shader.TileMode.CLAMP);

    Mark() {
        paint.setStrokeJoin(Paint.Join.ROUND);
        paint.setStrokeCap(Paint.Cap.ROUND);
        inscribed(mesh, 0);
    }

    private static float ease(float t) { return t < .5f ? 4 * t * t * t : 1 - (float) Math.pow(-2 * t + 2, 3) / 2; }
    private static float clamp(float t) { return Math.max(0, Math.min(1, t)); }

    /** The triangle inscribed in the mesh whose corners have each gone `u` of the way along their edge
     *  (0.5: the path of light at rest; 1: the mesh itself; 1.5: the path again, a third of a turn on). */
    private static void inscribed(Path out, float u) {
        out.rewind();
        for (int k = 0; k < 3; k++) {
            float s = (k + u) % 3;
            int i = (int) s;
            float f = s - i;
            float[] v = MarkShape.MESH;
            int a = 2 * i, b = 2 * ((i + 1) % 3);
            float x = v[a] + (v[b] - v[a]) * f, y = v[a + 1] + (v[b + 1] - v[a + 1]) * f;
            if (k == 0) out.moveTo(x, y); else out.lineTo(x, y);
        }
        out.close();
    }

    /** Draws the mark `size` wide, centred at (cx, cy), `ms` after it appeared, at `opacity`. */
    void draw(Canvas c, float cx, float cy, float size, long ms, float opacity) {
        c.save();
        c.translate(cx - size / 2, cy - size / 2);
        c.scale(size / 64, size / 64);
        // One turn, its afterimages catching up, a breath, then the next.
        float period = TURN_MS * (1 + GHOSTS * LAG + REST);
        float tau = (ms % (long) period) / TURN_MS;
        float e = ease(clamp(tau)), lit = (float) Math.sin(Math.PI * clamp(tau));

        paint.setShader(null);
        paint.setStyle(Paint.Style.STROKE);
        paint.setStrokeWidth(MarkShape.MOVING_MESH_LINE);
        paint.setColor(MarkShape.BONE);
        paint.setAlpha(Math.round(255 * .9f * opacity));
        c.drawPath(mesh, paint);

        paint.setShader(light);
        paint.setStrokeWidth(MarkShape.MOVING_PATH_LINE * MarkShape.GHOST_LINE);
        for (int k = 0; k < GHOSTS; k++) {
            float ek = ease(clamp(tau - (k + 1) * LAG));
            if (e - ek < .003f) continue;
            inscribed(path, .5f + ek);
            paint.setAlpha(Math.round(255 * MarkShape.GHOST_OPACITY * (float) Math.pow(1 - (float) k / GHOSTS, MarkShape.FADE) * opacity));
            c.drawPath(path, paint);
        }

        // The path: faint at rest, lit while it turns.
        float alpha = (.45f + .55f * Math.min(1, lit * 1.6f)) * opacity;
        inscribed(path, .5f + e);
        paint.setStrokeWidth(MarkShape.MOVING_PATH_LINE);
        paint.setAlpha(Math.round(255 * alpha));
        c.drawPath(path, paint);

        // The glint: a short dash running round the path, soft as the site's blur.
        measure.setPath(path, false);
        float length = measure.getLength(), f = (ms % (long) PULSE_MS) / PULSE_MS;
        paint.setShader(null);
        paint.setColor(MarkShape.FILAMENT);
        paint.setPathEffect(new DashPathEffect(new float[]{length * .09f, length * .91f}, length * (1 - f)));
        float[][] glow = {{7.6f, .12f}, {5f, .22f}, {3.2f, .4f}, {1.6f, .7f}};
        for (float[] g : glow) {
            paint.setStrokeWidth(g[0]);
            paint.setAlpha(Math.round(255 * g[1] * opacity));
            c.drawPath(path, paint);
        }
        paint.setPathEffect(null);
        c.restore();
    }
}
