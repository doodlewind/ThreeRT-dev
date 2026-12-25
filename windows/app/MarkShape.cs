// Written by brand/build.ts from brand/mark.ts: change it there.
namespace ThreeRT;

/// The mark's numbers, in its box of 64: x, y of the three corners. The path is light: a line, never filled.
public sealed record MarkShape(double[] Mesh, double[] Path, double MeshLine, double PathLine)
{
    public static readonly MarkShape Regular = new([18.39, 59.5, 4.78, 4.5, 59.22, 20.21], [11.59, 32, 32, 12.36, 38.81, 39.86], 3.2, 3.2);
    /// Up to 40 pixels.
    public static readonly MarkShape Small = new([18.89, 58.5, 5.77, 5.5, 58.23, 20.64], [12.33, 32, 32, 13.07, 38.56, 39.57], 4.4, 5);
    /// The light, from the path's first corner to its second.
    public static readonly uint[] Light = [0xff6a13, 0xffb454, 0xffebc4];
}
