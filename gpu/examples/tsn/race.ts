// One vec4 per lane: horizontal position in pixels, then RGB in [0, 1].
declare function upload(cars: Float32Array): void;

const cars = new Float32Array([
    24, 1, 0.25, 0.25,
    24, 1, 0.75, 0,
    24, 0, 1, 0.75,
    24, 0.25, 0.5, 1,
]);

export function advance(): void {
    for (let lane = 0; lane < 4; lane++) {
        cars[4 * lane] += 6 * (lane + 1);
    }
    upload(cars);
}
