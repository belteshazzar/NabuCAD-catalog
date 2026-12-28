// A plain block with a hole through it. Sent to test the publish service; not for merging.
export function testBlock(size = 20, hole = 6) {
  return box(size, size, size).subtract(cylinder(hole / 2, size + 2).translate(size / 2, size / 2, -1));
}
