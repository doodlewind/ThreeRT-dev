/// The mark's numbers, in its box of 64: x, y of the three corners. The path is light: a line, never filled.
/// Written by brand/build.ts from brand/mark.ts: change it there.
struct MarkShape {
    let mesh: [Double], path: [Double], meshLine: Double, pathLine: Double
    static let regular = MarkShape(mesh: [18.39, 59.5, 4.78, 4.5, 59.22, 20.21], path: [11.59, 32, 32, 12.36, 38.81, 39.86], meshLine: 3.2, pathLine: 3.2)
    /// Up to 40 points.
    static let small = MarkShape(mesh: [18.89, 58.5, 5.77, 5.5, 58.23, 20.64], path: [12.33, 32, 32, 13.07, 38.56, 39.57], meshLine: 4.4, pathLine: 5)
    static let bone: UInt32 = 0xece8e1
    /// The light, from the path's first corner to its second.
    static let light: [UInt32] = [0xff6a13, 0xffb454, 0xffebc4]
}
