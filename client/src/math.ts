import type { Vector } from './types';

export function add(a: Vector, b: Vector): Vector {
  return { x: a.x + b.x, y: a.y + b.y };
}

export function subtract(a: Vector, b: Vector): Vector {
  return { x: a.x - b.x, y: a.y - b.y };
}

export function scale(v: Vector, factor: number): Vector {
  return { x: v.x * factor, y: v.y * factor };
}

// Not Math.hypot: browsers approximate it differently, so two online clients
// could compute slightly different shots from the same input. +, * and sqrt
// are correctly rounded (IEEE 754), so this gives the same result everywhere.
export function length(v: Vector): number {
  return Math.sqrt(v.x * v.x + v.y * v.y);
}

export function normalize(v: Vector): Vector {
  const len = length(v);
  if (len === 0) return { x: 0, y: 0 };
  return { x: v.x / len, y: v.y / len };
}

export function clampMagnitude(v: Vector, maxLen: number): Vector {
  const len = length(v);
  if (len <= maxLen) return { ...v };
  const factor = maxLen / (len || 1);
  return scale(v, factor);
}

export function distance(a: Vector, b: Vector): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function lerpVector(a: Vector, b: Vector, t: number): Vector {
  return { x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t) };
}

export function rotate(v: Vector, radians: number): Vector {
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return { x: v.x * cos - v.y * sin, y: v.x * sin + v.y * cos };
}
