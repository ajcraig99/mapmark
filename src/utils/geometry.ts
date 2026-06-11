import type { LatLng } from "../types";

export function distancePointToLine(p: [number, number], a: [number, number], b: [number, number]): number {
	const dx = b[0] - a[0];
	const dy = b[1] - a[1];
	if (dx === 0 && dy === 0) {
		const ex = p[0] - a[0];
		const ey = p[1] - a[1];
		return Math.sqrt(ex * ex + ey * ey);
	}
	const t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy);
	const tc = Math.max(0, Math.min(1, t));
	const cx = a[0] + tc * dx;
	const cy = a[1] + tc * dy;
	const ex = p[0] - cx;
	const ey = p[1] - cy;
	return Math.sqrt(ex * ex + ey * ey);
}

export function douglasPeucker(points: Array<[number, number]>, tolerance: number): Array<[number, number]> {
	if (points.length < 3) return points.slice();
	let maxDist = 0;
	let index = 0;
	const last = points.length - 1;
	for (let i = 1; i < last; i++) {
		const d = distancePointToLine(points[i], points[0], points[last]);
		if (d > maxDist) {
			maxDist = d;
			index = i;
		}
	}
	if (maxDist > tolerance) {
		const left = douglasPeucker(points.slice(0, index + 1), tolerance);
		const right = douglasPeucker(points.slice(index), tolerance);
		return left.slice(0, -1).concat(right);
	}
	return [points[0], points[last]];
}

// Drop consecutive points that coincide (within a small epsilon in degrees).
// Used to strip the duplicate trailing vertex a double-click commit leaves
// behind on lines and polygons.
export function dedupeConsecutive(points: LatLng[], eps = 1e-7): LatLng[] {
	const out: LatLng[] = [];
	for (const p of points) {
		const last = out[out.length - 1];
		if (last && Math.abs(last[0] - p[0]) < eps && Math.abs(last[1] - p[1]) < eps) continue;
		out.push([p[0], p[1]]);
	}
	return out;
}
