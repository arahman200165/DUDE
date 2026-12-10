// Minimal C ABI over google/ink InProgressStroke for the visual-diff oracle: stock brush and raw inputs in, triangle mesh and outline out. Apache-2.0, see the repository NOTICE.
#include <emscripten.h>
#include <cstdint>
#include <vector>
#include "ink/brush/brush.h"
#include "ink/brush/brush_family.h"
#include "ink/brush/stock_brushes.h"
#include "ink/color/color.h"
#include "ink/strokes/in_progress_stroke.h"
#include "ink/strokes/input/stroke_input.h"
#include "ink/strokes/input/stroke_input_batch.h"
#include "ink/types/duration.h"
#include "ink/types/physical_distance.h"

static std::vector<float> g_out;

extern "C" {
EMSCRIPTEN_KEEPALIVE float* ink_buf() { return g_out.data(); }

// kind: 0 marker, 1 pressure pen, 2 highlighter. in: n * 6 floats (x, y, t_seconds, pressure, tilt_rad, orient_rad).
// unit_cm: physical size of one input unit in centimetres (96 dpi CSS px = 0.026458).
// Output buffer: [nv, nt, (x,y)*nv, (a,b,c)*nt, nOutlines, (len, idx...)*nOutlines]; returns floats written, negative on error.
EMSCRIPTEN_KEEPALIVE int ink_run(int kind, float size, float epsilon, float r, float g, float b, float a, float unit_cm, const float* in, int n) {
  using namespace ink;
  BrushFamily family = kind == 0 ? stock_brushes::Marker() : kind == 1 ? stock_brushes::PressurePen() : stock_brushes::Highlighter();
  auto brush = Brush::Create(family, Color::FromFloat(r, g, b, a), size, epsilon);
  if (!brush.ok()) return -1;
  std::vector<StrokeInput> inputs(n);
  for (int i = 0; i < n; ++i) {
    StrokeInput& s = inputs[i];
    s.tool_type = StrokeInput::ToolType::kStylus;
    s.position = {in[i * 6], in[i * 6 + 1]};
    s.elapsed_time = Duration32::Seconds(in[i * 6 + 2]);
    s.stroke_unit_length = PhysicalDistance::Centimeters(unit_cm);
    s.pressure = in[i * 6 + 3];
    s.tilt = Angle::Radians(in[i * 6 + 4]);
    s.orientation = Angle::Radians(in[i * 6 + 5]);
  }
  auto batch = StrokeInputBatch::Create(inputs);
  if (!batch.ok()) return -2;
  InProgressStroke stroke;
  stroke.Start(*brush);
  if (!stroke.EnqueueInputs(*batch, StrokeInputBatch()).ok()) return -3;
  stroke.FinishInputs();
  if (!stroke.UpdateShape(Duration32::Seconds(in[(n - 1) * 6 + 2])).ok()) return -4;
  const MutableMesh& mesh = stroke.GetMesh(0);
  uint32_t nv = mesh.VertexCount(), nt = mesh.TriangleCount();
  auto outlines = stroke.GetCoatOutlines(0);
  g_out.clear();
  g_out.reserve(3 + nv * 2 + nt * 3 + 1000);
  g_out.push_back((float)nv);
  g_out.push_back((float)nt);
  for (uint32_t i = 0; i < nv; ++i) { Point p = mesh.VertexPosition(i); g_out.push_back(p.x); g_out.push_back(p.y); }
  for (uint32_t i = 0; i < nt; ++i) { auto t = mesh.TriangleIndices(i); for (int k = 0; k < 3; ++k) g_out.push_back((float)t[k]); }
  g_out.push_back((float)outlines.size());
  for (auto o : outlines) { g_out.push_back((float)o.size()); for (uint32_t idx : o) g_out.push_back((float)idx); }
  return (int)g_out.size();
}
}
