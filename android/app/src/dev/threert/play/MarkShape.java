package dev.threert.play;

/** The mark's numbers, in its box of 64. The path is light: a line, never filled. Written by brand/build.ts from brand/mark.ts: change it there. */
public final class MarkShape {
    private MarkShape() {}
    public static final int BONE = 0xffece8e1, EMBER = 0xffff6a13, TUNGSTEN = 0xffffb454, FILAMENT = 0xffffebc4;
    /** x, y of the three corners. */
    public static final float[] MESH = {18.39f, 59.5f, 4.78f, 4.5f, 59.22f, 20.21f}, PATH = {11.59f, 32f, 32f, 12.36f, 38.81f, 39.86f};
    /** On the move. */
    public static final float MOVING_MESH_LINE = 2f, MOVING_PATH_LINE = 1.8f;
    /** Up to 40 px. */
    public static final float[] SMALL_MESH = {18.89f, 58.5f, 5.77f, 5.5f, 58.23f, 20.64f}, SMALL_PATH = {12.33f, 32f, 32f, 13.07f, 38.56f, 39.57f};
    public static final float SMALL_MESH_LINE = 4.4f, SMALL_PATH_LINE = 5f;
    /** A turn, and its afterimages: how many, how far each is behind the one before, their lines and how they fade. */
    public static final float TURN_MS = 1700f, LAG = 0.034f, GHOST_LINE = 0.6f, GHOST_OPACITY = 0.6f, FADE = 1.5f;
    public static final int GHOSTS = 10;
}
