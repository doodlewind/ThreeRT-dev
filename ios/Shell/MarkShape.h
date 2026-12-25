// The mark's numbers, in its box of 64. The path is light: a line, never filled.
// Written by brand/build.ts from brand/mark.ts: change it there.
#import <CoreGraphics/CoreGraphics.h>

static const CGFloat MarkMesh[3][2] = {{18.39, 59.5}, {4.78, 4.5}, {59.22, 20.21}};
static const CGFloat MarkMeshLine = 2, MarkPathLine = 1.8;
/** Where the light begins and ends. */
static const CGPoint MarkLightFrom = {11.59, 32}, MarkLightTo = {32, 12.36};
#define MARK_BONE 0xec / 255.0, 0xe8 / 255.0, 0xe1 / 255.0
#define MARK_EMBER 0xff / 255.0, 0x6a / 255.0, 0x13 / 255.0
#define MARK_TUNGSTEN 0xff / 255.0, 0xb4 / 255.0, 0x54 / 255.0
#define MARK_FILAMENT 0xff / 255.0, 0xeb / 255.0, 0xc4 / 255.0
/** A turn, and its afterimages: how many, how far each is behind the one before, their lines and how they fade. */
static const CGFloat MarkTurn = 1700, MarkLag = 0.034, MarkGhostLine = 0.6, MarkGhostOpacity = 0.6, MarkFade = 1.5;
static const int MarkGhosts = 10;
