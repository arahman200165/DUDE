// Phase 32-SS4 Milestone 964 part A: prototype of the Hub "dude-recognizer" helper (PD-229).
//
//   recognizer-spike info
//   recognizer-spike ocr <image> [--max-dim N] [--max-pixels N] [--max-bytes N] [--no-guard] [--scale F]
//   recognizer-spike ink <strokes.json> [--mode analyzer|recognizer|both]
//
// C++/WinRT, no packaging identity, plain Win32 console process. Output is a single JSON document on stdout;
// failures are JSON {"ok":false,"error":..., "code":...} with a non-zero exit code. Nothing is written to disk.
#include <unknwn.h>
#include <windows.h>
#include <psapi.h>
#include <shlobj.h>
#pragma comment(lib, "psapi.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")

#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Foundation.Numerics.h>
#include <winrt/Windows.Data.Json.h>
#include <winrt/Windows.Globalization.h>
#include <winrt/Windows.Graphics.Imaging.h>
#include <winrt/Windows.Media.Ocr.h>
#include <winrt/Windows.Storage.Streams.h>
#include <winrt/Windows.UI.Input.Inking.h>
#include <winrt/Windows.UI.Input.Inking.Analysis.h>

#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iterator>
#include <string>
#include <vector>

using namespace winrt;
using namespace winrt::Windows::Foundation;
using namespace winrt::Windows::Foundation::Collections;
namespace Imaging = winrt::Windows::Graphics::Imaging;
namespace Ocr = winrt::Windows::Media::Ocr;
namespace Inking = winrt::Windows::UI::Input::Inking;
namespace Analysis = winrt::Windows::UI::Input::Inking::Analysis;
namespace Json = winrt::Windows::Data::Json;
namespace Streams = winrt::Windows::Storage::Streams;

namespace {

using Clock = std::chrono::steady_clock;
double msSince(Clock::time_point t0) {
  return std::chrono::duration<double, std::milli>(Clock::now() - t0).count();
}

std::string utf8(const hstring& s) {
  if (s.empty()) return {};
  int n = WideCharToMultiByte(CP_UTF8, 0, s.c_str(), (int)s.size(), nullptr, 0, nullptr, nullptr);
  std::string out(n, '\0');
  WideCharToMultiByte(CP_UTF8, 0, s.c_str(), (int)s.size(), out.data(), n, nullptr, nullptr);
  return out;
}

std::string esc(const std::string& s) {
  std::string o = "\"";
  for (unsigned char c : s) {
    switch (c) {
      case '"': o += "\\\""; break;
      case '\\': o += "\\\\"; break;
      case '\n': o += "\\n"; break;
      case '\r': o += "\\r"; break;
      case '\t': o += "\\t"; break;
      default:
        if (c < 0x20) { char b[8]; std::snprintf(b, sizeof b, "\\u%04x", c); o += b; }
        else o += (char)c;
    }
  }
  return o + "\"";
}
std::string esc(const hstring& s) { return esc(utf8(s)); }

double peakMB() { PROCESS_MEMORY_COUNTERS pmc{}; GetProcessMemoryInfo(GetCurrentProcess(), &pmc, sizeof pmc); return pmc.PeakWorkingSetSize / 1048576.0; }

// The Windows ink recognizers are registered with %CommonProgramFiles% paths. A process started with a scrubbed environment (the Hub's
// allowlisted worker env) has no CommonProgramFiles, and then InkRecognizerContainer reports "no handwriting recognizers registered"
// and InkAnalyzer ACCESS-VIOLATES. Restore it from the known-folder API when it is missing.
void ensureInkEnvironment() {
  wchar_t probe[4];
  if (GetEnvironmentVariableW(L"CommonProgramFiles", probe, 4) != 0) return;
  PWSTR path = nullptr;
  if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_ProgramFilesCommon, 0, nullptr, &path)) && path) SetEnvironmentVariableW(L"CommonProgramFiles", path);
  if (path) CoTaskMemFree(path);
}

std::string num(double v) { char b[40]; std::snprintf(b, sizeof b, "%.2f", v); return b; }

int fail(const std::string& code, const std::string& msg, int exitCode = 2) {
  std::printf("{\"ok\":false,\"code\":%s,\"error\":%s}\n", esc(code).c_str(), esc(msg).c_str());
  return exitCode;
}

std::wstring widen(const char* s) {
  int n = MultiByteToWideChar(CP_UTF8, 0, s, -1, nullptr, 0);
  std::wstring w(n > 0 ? n - 1 : 0, L'\0');
  if (n > 1) MultiByteToWideChar(CP_UTF8, 0, s, -1, w.data(), n);
  return w;
}

bool readFile(const std::wstring& path, std::vector<uint8_t>& out, uint64_t maxBytes, uint64_t& size) {
  std::ifstream f(path, std::ios::binary | std::ios::ate);
  if (!f) return false;
  size = (uint64_t)f.tellg();
  if (size > maxBytes) return true;  // caller checks size
  f.seekg(0);
  out.resize((size_t)size);
  f.read(reinterpret_cast<char*>(out.data()), (std::streamsize)size);
  return true;
}

// --- Header-only dimension sniff (no decoder, no pixel memory): the PD-236 "refuse before decoding" check. ---
struct Dim { bool ok = false; uint64_t w = 0, h = 0; const char* fmt = "?"; };

Dim sniffDims(const std::vector<uint8_t>& b) {
  Dim d;
  auto be32 = [&](size_t o) { return ((uint32_t)b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]; };
  auto le32 = [&](size_t o) { return (uint32_t)b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | ((uint32_t)b[o + 3] << 24); };
  auto be16 = [&](size_t o) { return (uint32_t)((b[o] << 8) | b[o + 1]); };
  if (b.size() >= 24 && std::memcmp(b.data(), "\x89PNG\r\n\x1a\n", 8) == 0 && std::memcmp(&b[12], "IHDR", 4) == 0) {
    d = {true, be32(16), be32(20), "png"};
  } else if (b.size() >= 4 && b[0] == 0xFF && b[1] == 0xD8) {
    size_t i = 2;
    while (i + 9 < b.size()) {
      if (b[i] != 0xFF) { i++; continue; }
      uint8_t m = b[i + 1];
      if (m == 0xFF) { i++; continue; }
      if (m == 0xD8 || (m >= 0xD0 && m <= 0xD7) || m == 0x01) { i += 2; continue; }
      size_t len = be16(i + 2);
      if ((m >= 0xC0 && m <= 0xCF) && m != 0xC4 && m != 0xC8 && m != 0xCC) {
        d = {true, be16(i + 7), be16(i + 5), "jpeg"};
        break;
      }
      i += 2 + len;
    }
  } else if (b.size() >= 26 && b[0] == 'B' && b[1] == 'M') {
    int32_t w = (int32_t)le32(18), h = (int32_t)le32(22);
    d = {true, (uint64_t)(w < 0 ? -(int64_t)w : w), (uint64_t)(h < 0 ? -(int64_t)h : h), "bmp"};
  } else if (b.size() >= 10 && std::memcmp(b.data(), "GIF8", 4) == 0) {
    d = {true, (uint32_t)(b[6] | (b[7] << 8)), (uint32_t)(b[8] | (b[9] << 8)), "gif"};
  }
  return d;
}

// ---------------------------------------------------------------------------------------------------------
int cmdInfo() {
  std::string o = "{\"ok\":true,\"ocr\":{\"maxImageDimension\":" + std::to_string(Ocr::OcrEngine::MaxImageDimension()) +
                  ",\"availableRecognizerLanguages\":[";
  bool first = true;
  for (auto const& l : Ocr::OcrEngine::AvailableRecognizerLanguages()) {
    if (!first) o += ",";
    first = false;
    o += "{\"tag\":" + esc(l.LanguageTag()) + ",\"name\":" + esc(l.DisplayName()) + "}";
  }
  o += "],\"enUsSupported\":";
  o += Ocr::OcrEngine::IsLanguageSupported(Windows::Globalization::Language(L"en-US")) ? "true" : "false";
  o += "},\"ink\":{\"recognizers\":[";
  Inking::InkRecognizerContainer rc;
  first = true;
  for (auto const& r : rc.GetRecognizers()) {
    if (!first) o += ",";
    first = false;
    o += esc(r.Name());
  }
  o += "]}}";
  std::puts(o.c_str()); std::fflush(stdout);
  return 0;
}

int cmdOcr(int argc, char** argv) {
  if (argc < 3) return fail("usage", "ocr <image>");
  std::wstring path = widen(argv[2]);
  uint64_t maxDim = 10000, maxPixels = 40ull * 1000 * 1000, maxBytes = 50ull * 1024 * 1024;
  bool guard = true;
  double scale = 1.0;
  for (int i = 3; i < argc; i++) {
    std::string a = argv[i];
    if (a == "--max-dim" && i + 1 < argc) maxDim = std::strtoull(argv[++i], nullptr, 10);
    else if (a == "--max-pixels" && i + 1 < argc) maxPixels = std::strtoull(argv[++i], nullptr, 10);
    else if (a == "--max-bytes" && i + 1 < argc) maxBytes = std::strtoull(argv[++i], nullptr, 10);
    else if (a == "--no-guard") guard = false;
    else if (a == "--scale" && i + 1 < argc) scale = std::atof(argv[++i]);
  }
  auto t0 = Clock::now();
  std::vector<uint8_t> bytes;
  uint64_t size = 0;
  if (!readFile(path, bytes, guard ? maxBytes : (1ull << 31), size)) return fail("io", "cannot open input");
  if (guard && size > maxBytes) return fail("too-large-bytes", "file is " + std::to_string(size) + " bytes, limit " + std::to_string(maxBytes), 3);
  double tRead = msSince(t0);

  // Guard 1: header sniff on the raw bytes (does not touch a decoder).
  auto t1 = Clock::now();
  Dim sniff = sniffDims(bytes);
  double tSniff = msSince(t1);
  if (guard) {
    if (!sniff.ok) return fail("unknown-format", "not a PNG, JPEG, BMP or GIF header", 3);
    if (sniff.w == 0 || sniff.h == 0 || sniff.w > maxDim || sniff.h > maxDim || sniff.w * sniff.h > maxPixels) {
      std::printf("{\"ok\":false,\"code\":\"image-too-large\",\"error\":%s,\"declared\":{\"width\":%llu,\"height\":%llu,\"format\":\"%s\"},\"headerCheckMs\":%s,\"decoded\":false,\"peakWorkingSetMB\":%s}\n",
                  esc("declared dimensions exceed limits before decoding").c_str(), (unsigned long long)sniff.w, (unsigned long long)sniff.h, sniff.fmt, num(tSniff).c_str(), num(peakMB()).c_str());
      return 3;
    }
  }

  auto t2 = Clock::now();
  Streams::InMemoryRandomAccessStream stream;
  {
    Streams::DataWriter w(stream);
    w.WriteBytes(array_view<const uint8_t>(bytes.data(), bytes.data() + bytes.size()));
    w.StoreAsync().get();
    w.DetachStream();
    stream.Seek(0);
  }
  Imaging::BitmapDecoder decoder = Imaging::BitmapDecoder::CreateAsync(stream).get();
  // Guard 2: dimensions as reported by the WIC decoder (still no pixel buffer allocated).
  uint32_t pw = decoder.PixelWidth(), ph = decoder.PixelHeight();
  if (guard && (pw > maxDim || ph > maxDim || (uint64_t)pw * ph > maxPixels)) {
    return fail("image-too-large", "decoder-reported dimensions exceed limits", 3);
  }
  Imaging::SoftwareBitmap bmp{nullptr};
  if (scale != 1.0) {
    Imaging::BitmapTransform tr;
    tr.ScaledWidth((uint32_t)(pw * scale));
    tr.ScaledHeight((uint32_t)(ph * scale));
    tr.InterpolationMode(Imaging::BitmapInterpolationMode::Fant);
    bmp = decoder.GetSoftwareBitmapAsync(Imaging::BitmapPixelFormat::Bgra8, Imaging::BitmapAlphaMode::Premultiplied, tr,
                                         Imaging::ExifOrientationMode::IgnoreExifOrientation, Imaging::ColorManagementMode::DoNotColorManage).get();
  } else {
    bmp = decoder.GetSoftwareBitmapAsync(Imaging::BitmapPixelFormat::Bgra8, Imaging::BitmapAlphaMode::Premultiplied).get();
  }
  double tDecode = msSince(t2);

  auto t3 = Clock::now();
  Ocr::OcrEngine engine = Ocr::OcrEngine::TryCreateFromLanguage(Windows::Globalization::Language(L"en-US"));
  if (!engine) return fail("engine-unavailable", "OcrEngine::TryCreateFromLanguage(en-US) returned null (English OCR language pack missing)", 4);
  double tEngine = msSince(t3);
  uint32_t maxImg = Ocr::OcrEngine::MaxImageDimension();
  if (bmp.PixelWidth() > (int)maxImg || bmp.PixelHeight() > (int)maxImg) {
    return fail("exceeds-engine-max", "image larger than OcrEngine::MaxImageDimension (" + std::to_string(maxImg) + ")", 3);
  }
  auto t4 = Clock::now();
  Ocr::OcrResult result = engine.RecognizeAsync(bmp).get();
  double tRec = msSince(t4);

  std::string o = "{\"ok\":true,\"engine\":\"windows-media-ocr\",\"language\":" + esc(engine.RecognizerLanguage().LanguageTag()) +
                  ",\"image\":{\"format\":\"" + sniff.fmt + "\",\"width\":" + std::to_string(bmp.PixelWidth()) + ",\"height\":" + std::to_string(bmp.PixelHeight()) +
                  ",\"fileBytes\":" + std::to_string(size) + ",\"scale\":" + num(scale) + "},\"maxImageDimension\":" + std::to_string(maxImg) +
                  ",\"timingMs\":{\"read\":" + num(tRead) + ",\"headerSniff\":" + num(tSniff) + ",\"decode\":" + num(tDecode) + ",\"engineCreate\":" + num(tEngine) +
                  ",\"recognize\":" + num(tRec) + ",\"total\":" + num(msSince(t0)) + "},\"peakWorkingSetMB\":" + num(peakMB());
  o += ",\"text\":" + esc(result.Text()) + ",\"lines\":[";
  bool fl = true;
  for (auto const& line : result.Lines()) {
    if (!fl) o += ",";
    fl = false;
    o += "{\"text\":" + esc(line.Text()) + ",\"words\":[";
    bool fw = true;
    for (auto const& w : line.Words()) {
      if (!fw) o += ",";
      fw = false;
      auto r = w.BoundingRect();
      o += "{\"text\":" + esc(w.Text()) + ",\"bbox\":[" + num(r.X) + "," + num(r.Y) + "," + num(r.Width) + "," + num(r.Height) + "]}";
    }
    o += "]}";
  }
  o += "]}";
  std::puts(o.c_str()); std::fflush(stdout);
  return 0;
}

// --- ink ---------------------------------------------------------------------------------------------------
struct Loaded {
  Inking::InkStrokeContainer container;
  size_t strokes = 0, points = 0;
};

bool loadStrokes(const std::wstring& path, Loaded& out, std::string& err) {
  std::vector<uint8_t> bytes;
  uint64_t size = 0;
  if (!readFile(path, bytes, 64ull << 20, size) || size > (64ull << 20)) { err = "cannot read strokes file"; return false; }
  std::string text(bytes.begin(), bytes.end());
  Json::JsonObject root{nullptr};
  if (!Json::JsonObject::TryParse(to_hstring(text), root)) { err = "invalid JSON"; return false; }
  Inking::InkStrokeBuilder builder;
  Numerics::float3x2 identity = Numerics::float3x2::identity();
  for (auto const& sv : root.GetNamedArray(L"strokes")) {
    auto pts = sv.GetObject().GetNamedArray(L"points");
    std::vector<Inking::InkPoint> v;
    for (auto const& pv : pts) {
      auto p = pv.GetObject();
      Point pos{(float)p.GetNamedNumber(L"x"), (float)p.GetNamedNumber(L"y")};
      float pressure = (float)p.GetNamedNumber(L"p", 0.5);
      uint64_t ts = (uint64_t)(p.GetNamedNumber(L"t", 0.0) * 1000.0);  // ms -> microseconds
      v.emplace_back(pos, pressure, 0.0f, 0.0f, ts);
    }
    if (v.size() < 2) continue;
    auto stroke = builder.CreateStrokeFromInkPoints(v, identity);
    out.container.AddStroke(stroke);
    out.strokes++;
    out.points += v.size();
  }
  return true;
}

int cmdInk(int argc, char** argv) {
  if (argc < 3) return fail("usage", "ink <strokes.json>");
  std::string mode = "analyzer";
  for (int i = 3; i < argc; i++) {
    if (std::string(argv[i]) == "--mode" && i + 1 < argc) mode = argv[++i];
  }
  ensureInkEnvironment();
  {
    // Refuse before InkAnalyzer touches anything: without a registered recognizer it crashes the process instead of failing.
    Inking::InkRecognizerContainer probeRc;
    if (probeRc.GetRecognizers().Size() == 0) return fail("no-ink-recognizers", "no handwriting recognizers registered (handwriting language feature missing, or CommonProgramFiles unavailable)", 4);
  }
  auto t0 = Clock::now();
  Loaded loaded;
  std::string err;
  if (!loadStrokes(widen(argv[2]), loaded, err)) return fail("input", err);
  double tLoad = msSince(t0);

  std::string o = "{\"ok\":true,\"strokes\":" + std::to_string(loaded.strokes) + ",\"points\":" + std::to_string(loaded.points) +
                  ",\"loadMs\":" + num(tLoad);
  int status = 0;

  if (mode == "analyzer" || mode == "both") {
    auto t = Clock::now();
    o += ",\"analyzer\":";
    try {
      Analysis::InkAnalyzer analyzer;
      analyzer.AddDataForStrokes(loaded.container.GetStrokes());
      auto res = analyzer.AnalyzeAsync().get();
      double tA = msSince(t);
      o += "{\"api\":\"Windows.UI.Input.Inking.Analysis.InkAnalyzer\",\"status\":" +
           std::to_string((int)res.Status()) + ",\"analyzeMs\":" + num(tA) + ",\"lines\":[";
      auto root = analyzer.AnalysisRoot();
      auto lines = root.FindNodes(Analysis::InkAnalysisNodeKind::Line);
      std::string text;
      bool fl = true;
      for (auto const& node : lines) {
        auto line = node.as<Analysis::InkAnalysisLine>();
        if (!fl) { o += ","; text += "\n"; }
        fl = false;
        text += utf8(line.RecognizedText());
        auto br = line.BoundingRect();
        o += "{\"text\":" + esc(line.RecognizedText()) + ",\"bbox\":[" + num(br.X) + "," + num(br.Y) + "," + num(br.Width) + "," + num(br.Height) + "],\"words\":[";
        bool fw = true;
        for (auto const& child : line.Children()) {
          if (child.Kind() != Analysis::InkAnalysisNodeKind::InkWord) continue;
          auto word = child.as<Analysis::InkAnalysisInkWord>();
          if (!fw) o += ",";
          fw = false;
          o += "{\"text\":" + esc(word.RecognizedText()) + ",\"alternates\":[";
          bool fa = true;
          for (auto const& alt : word.TextAlternates()) {
            if (!fa) o += ",";
            fa = false;
            o += esc(alt);
          }
          o += "]}";
        }
        o += "]}";
      }
      o += "],\"text\":" + esc(text) + "}";
    } catch (hresult_error const& e) {
      o += "{\"error\":" + esc(e.message()) + ",\"hresult\":" + std::to_string((int32_t)e.code().value) + "}";
      status = 5;
    }
  }

  if (mode == "recognizer" || mode == "both") {
    auto t = Clock::now();
    o += ",\"recognizer\":";
    try {
      Inking::InkRecognizerContainer rc;
      auto recs = rc.GetRecognizers();
      std::string names;
      bool fn = true;
      for (auto const& r : recs) { if (!fn) names += ","; fn = false; names += esc(r.Name()); }
      // A fresh container: sharing one InkStrokeContainer between InkAnalyzer and InkRecognizerContainer crashed intermittently (heap corruption) in "both" mode.
      Loaded fresh; std::string err2;
      if (!loadStrokes(widen(argv[2]), fresh, err2)) return fail("input", err2);
      auto results = rc.RecognizeAsync(fresh.container, Inking::InkRecognitionTarget::All).get();
      double tR = msSince(t);
      o += "{\"api\":\"Windows.UI.Input.Inking.InkRecognizerContainer\",\"recognizers\":[" + names + "],\"recognizeMs\":" + num(tR) + ",\"results\":[";
      bool fr = true;
      std::string text;
      for (auto const& r : results) {
        if (!fr) { o += ","; text += " "; }
        fr = false;
        auto cands = r.GetTextCandidates();
        o += "{\"candidates\":[";
        bool fc = true;
        for (auto const& c : cands) {
          if (!fc) o += ",";
          fc = false;
          o += esc(c);
        }
        o += "]}";
        if (cands.Size() > 0) text += utf8(cands.GetAt(0));
      }
      o += "],\"text\":" + esc(text) + "}";
    } catch (hresult_error const& e) {
      o += "{\"error\":" + esc(e.message()) + ",\"hresult\":" + std::to_string((int32_t)e.code().value) + "}";
      status = 5;
    }
  }
  o += ",\"totalMs\":" + num(msSince(t0)) + "}";
  std::puts(o.c_str()); std::fflush(stdout);
  return status;
}

}  // namespace

int main(int argc, char** argv) {
  SetConsoleOutputCP(CP_UTF8);
  try {
    init_apartment(apartment_type::multi_threaded);
    if (argc < 2) return fail("usage", "recognizer-spike info | ocr <image> | ink <strokes.json>");
    std::string cmd = argv[1];
    if (cmd == "info") { ensureInkEnvironment(); return cmdInfo(); }
    if (cmd == "ocr") return cmdOcr(argc, argv);
    if (cmd == "ink") return cmdInk(argc, argv);
    return fail("usage", "unknown command");
  } catch (hresult_error const& e) {
    return fail("winrt-" + std::to_string((uint32_t)e.code().value), utf8(e.message()), 5);
  } catch (std::exception const& e) {
    return fail("exception", e.what(), 5);
  }
}
