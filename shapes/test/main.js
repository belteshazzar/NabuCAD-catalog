// NabuCAD kitchen-sink demo — write JavaScript, see the model.
// Units are mm, Y is up, the build plate is y = 0. Click "API" for the full list.
// Each block below shows one capability; they are spread out on the plate.
// Dimensions declared up top keep the model parametric: change a number, the model rebuilds.
const T = 10;          // mounting block thickness
const CUP_WALL = 1.6;  // cup wall thickness
const TEXT_SIZE = 7;   // tag text size
const SHOW_TEXT = true;

const parts = [];
// place(shape, x, z, color, name?) — names show up in the Parts panel (top right of the viewport)
const place = (shape, x, z, color, name) => {
  let s = shape.onPlate().translate(x, 0, z).color(color);
  if (name) s = s.name(name);
  parts.push(s);
};


place(box(12, 8, 10), 0, 0, '#8fb3ff');

return parts;
