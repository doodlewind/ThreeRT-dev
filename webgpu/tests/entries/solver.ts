// Turns a wheel with a ring at either end (workers.ts). The rings stay upright.
import { Group, Matrix4, Object3D, Vector3 } from "three";

const wheel = new Group(), at = new Vector3(), place = new Matrix4();
wheel.add(new Object3D().translateX(-1.35), new Object3D().translateX(1.35));

onmessage = ({ data: places }: MessageEvent<Float32Array<ArrayBuffer>>) => {
  wheel.rotation.z += Math.PI / 4;
  wheel.children.forEach((ring, i) => place.setPosition(ring.getWorldPosition(at)).toArray(places, 16 * i));
  postMessage(places, { transfer: [places.buffer] });
};
