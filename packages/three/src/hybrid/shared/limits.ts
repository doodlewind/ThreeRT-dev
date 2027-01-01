/// <reference types="@webgpu/types" />

/** Storage buffers that a pass with rays can bind. It has two uniform buffers and the scene besides, and on some devices all
 * of these together have a limit too. */
export function rayBuffers(limits: GPUSupportedLimits & { maxBuffersAndAccelerationStructuresPerShaderStage?: number }) {
  return Math.min(limits.maxStorageBuffersPerShaderStage, (limits.maxBuffersAndAccelerationStructuresPerShaderStage ?? Infinity) - 3);
}
