// DUDE-DevTools Windows system helper: handwriting recognition, `recognizeInk` (Phase 32-SS4, Milestone 973 part B, PD-224 and PD-229).
//
// The renderer sends strokes (never a path): `{"strokes":[{"start":0,"x":[...],"y":[...],"t":[...],"pressure":[...]}, ...]}`. The engine is
// `Windows.UI.Input.Inking.InkRecognizerContainer` fed with strokes built by `InkStrokeBuilder` (NOT `InkAnalyzer`: lower CER on 3 of 4 stroke classes,
// Milestone 964). The answer is one line of text per visual line (the top candidate of each recognized word, joined by a space), the indexes of the input
// strokes each line covers, and the recognizer's name. The WinRT API exposes no confidence value, so none is reported.
//
// PD-229, "one ink API per process" and "a crash is engine unavailable": this long-lived helper never touches the ink APIs itself. `recognizeInk` spawns THIS
// executable again as a short-lived worker (`windows-sys.exe --ink-recognize`), writes the request to its stdin, reads one JSON document from its stdout and
// kills it at a wall-clock deadline. The worker restores %CommonProgramFiles% (the recognizers are registered under it and the API access-violates without it),
// refuses to run when no English handwriting recognizer is registered (`reason: "handwriting-language-missing"`), and any non-zero exit (including an access
// violation) reaches the caller as a failure, which the renderer reads as "engine unavailable". The worker is in a kill-on-close job object so it cannot
// outlive this helper.
//
// An empty stroke list is the availability probe: no recognition runs, the answer says whether an English recognizer is registered.
//
// Manual smoke test (no test harness runs native code in this repo):
//   build\windows-sys.exe --ink-recognize < request.json        (the worker alone; prints the result document)
//   echo {"id":1,"method":"recognizeInk","params":{"strokes":[]}} | build\windows-sys.exe     (through the RPC loop)
// common.hpp defines these too; they must come before the first windows.h so min/max stay usable for std::min/std::max.
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <unknwn.h>
#include "common.hpp"

#include <fcntl.h>
#include <io.h>
#include <shlobj.h>

#pragma comment(lib, "shell32.lib")  // SHGetKnownFolderPath: the link line in scripts/build-network-helper.ps1 needs no edit

#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Foundation.Numerics.h>
#include <winrt/Windows.UI.Input.Inking.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <thread>
#include <unordered_map>

namespace sys { namespace {

// Hard bounds, mirrored by apps/desktop/sys-validation.ts (the renderer side) and enforced again here and in the worker.
constexpr size_t kMaxStrokes = 4000;
constexpr size_t kMaxPointsPerStroke = 12000;
constexpr size_t kMaxTotalPoints = 150000;
constexpr double kMaxCoordinate = 1000000.0;
constexpr double kMaxTime = 86400000.0;       // ms inside one stroke
constexpr double kMaxStart = 100000000000000.0;  // ms
constexpr size_t kMaxRequestBytes = 64u << 20;
constexpr size_t kMaxResponseBytes = 4u << 20;
constexpr DWORD kWorkerDeadlineMs = 25000;

constexpr const char* kEngine = "windows-ink-recognizer";
constexpr const char* kLanguage = "en";

struct InkStrokeData {
  double start = 0;
  std::vector<double> x, y, t, pressure;
};

bool numberArray(const JsonValue* v, size_t maxCount, double lo, double hi, std::vector<double>& out) {
  if (!v || v->kind != JsonValue::Array || v->items.size() > maxCount) return false;
  out.reserve(v->items.size());
  for (const JsonValue& item : v->items) {
    if (item.kind != JsonValue::Number || !std::isfinite(item.number) || item.number < lo || item.number > hi) return false;
    out.push_back(item.number);
  }
  return true;
}

// Strict parse of `{"strokes":[...]}` into columns. False for anything outside the bounds above.
bool parseStrokes(const JsonValue* params, std::vector<InkStrokeData>& strokes) {
  if (!params || params->kind != JsonValue::Object) return false;
  const JsonValue* list = params->find("strokes");
  if (!list || list->kind != JsonValue::Array || list->items.size() > kMaxStrokes) return false;
  size_t total = 0;
  strokes.reserve(list->items.size());
  for (const JsonValue& item : list->items) {
    if (item.kind != JsonValue::Object) return false;
    InkStrokeData s;
    const JsonValue* start = item.find("start");
    if (!start || start->kind != JsonValue::Number || !std::isfinite(start->number) || start->number < 0 || start->number > kMaxStart) return false;
    s.start = start->number;
    if (!numberArray(item.find("x"), kMaxPointsPerStroke, -kMaxCoordinate, kMaxCoordinate, s.x)) return false;
    if (!numberArray(item.find("y"), kMaxPointsPerStroke, -kMaxCoordinate, kMaxCoordinate, s.y)) return false;
    if (!numberArray(item.find("t"), kMaxPointsPerStroke, 0, kMaxTime, s.t)) return false;
    if (!numberArray(item.find("pressure"), kMaxPointsPerStroke, 0, 1, s.pressure)) return false;
    if (s.x.empty() || s.x.size() != s.y.size() || s.x.size() != s.t.size() || s.x.size() != s.pressure.size()) return false;
    total += s.x.size();
    if (total > kMaxTotalPoints) return false;
    strokes.push_back(std::move(s));
  }
  return true;
}

void appendNumber(std::string& out, double value, const char* format) {
  char buf[48];
  std::snprintf(buf, sizeof buf, format, value);
  out += buf;
}

void appendColumn(std::string& out, const char* name, const std::vector<double>& column, const char* format) {
  out += "\"";
  out += name;
  out += "\":[";
  for (size_t i = 0; i < column.size(); i++) {
    if (i) out.push_back(',');
    appendNumber(out, column[i], format);
  }
  out += "]";
}

std::string serializeStrokes(const std::vector<InkStrokeData>& strokes) {
  std::string out = "{\"strokes\":[";
  for (size_t i = 0; i < strokes.size(); i++) {
    if (i) out.push_back(',');
    const InkStrokeData& s = strokes[i];
    out += "{\"start\":";
    appendNumber(out, s.start, "%.0f");
    out.push_back(',');
    appendColumn(out, "x", s.x, "%.9g");
    out.push_back(',');
    appendColumn(out, "y", s.y, "%.9g");
    out.push_back(',');
    appendColumn(out, "t", s.t, "%.0f");
    out.push_back(',');
    appendColumn(out, "pressure", s.pressure, "%.5g");
    out.push_back('}');
  }
  out += "]}";
  return out;
}

std::string unavailable(const char* reason) {
  std::string out = std::string("{\"available\":false,\"reason\":\"") + reason + "\",\"engine\":\"" + kEngine + "\",\"recognizer\":\"\",\"language\":\"" + kLanguage + "\",\"lines\":[]}";
  return out;
}

// %CommonProgramFiles% is where the handwriting recognizers are registered (and %SystemDrive% anchors their cache). A process with a scrubbed environment (a service, a Hub worker) has none,
// and then InkRecognizerContainer reports "no handwriting recognizers registered" (and InkAnalyzer access-violates). Restore it from the known-folder API.
void ensureInkEnvironment() {
  wchar_t probe[4];
  if (GetEnvironmentVariableW(L"CommonProgramFiles", probe, 4) != 0) return;
  PWSTR path = nullptr;
  if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_ProgramFilesCommon, 0, nullptr, &path)) && path) SetEnvironmentVariableW(L"CommonProgramFiles", path);
  if (path) CoTaskMemFree(path);
  // Found by the Milestone 973 smoke test: with no %SystemDrive% the recognizer's cache path stays the literal "%SystemDrive%\\ProgramData\\..." and it creates that
  // folder tree under the CURRENT DIRECTORY. Restore it from the system directory's drive letter.
  wchar_t drive[4];
  if (GetEnvironmentVariableW(L"SystemDrive", drive, 4) == 0) {
    wchar_t system[MAX_PATH];
    UINT n = GetSystemDirectoryW(system, MAX_PATH);
    if (n >= 2 && n < MAX_PATH && system[1] == L':') { system[2] = L'\0'; SetEnvironmentVariableW(L"SystemDrive", system); }
  }
}

namespace Inking = winrt::Windows::UI::Input::Inking;

// The English recognizer: "Microsoft English (US) Handwriting Recognizer" first, any other English one second. Another language alone is refused,
// because the record claims `en` and a German recognizer would misread English quietly.
bool pickEnglish(Inking::InkRecognizerContainer const& container, Inking::InkRecognizer& chosen) {
  Inking::InkRecognizer fallback{nullptr};
  for (auto const& recognizer : container.GetRecognizers()) {
    std::string name = narrow(std::wstring(recognizer.Name()));
    if (name.find("English (US)") != std::string::npos) { chosen = recognizer; return true; }
    if (!fallback && name.find("English") != std::string::npos) fallback = recognizer;
  }
  if (fallback) { chosen = fallback; return true; }
  return false;
}

struct Rect { float top, bottom; };

// Words come back in reading order; group them into visual lines by vertical overlap of the word's stroke bounds with the line so far.
std::string recognize(const std::vector<InkStrokeData>& input) {
  Inking::InkRecognizerContainer container;
  Inking::InkRecognizer chosen{nullptr};
  if (container.GetRecognizers().Size() == 0 || !pickEnglish(container, chosen)) return unavailable("handwriting-language-missing");
  container.SetDefaultRecognizer(chosen);
  std::string recognizerName = narrow(std::wstring(chosen.Name()));
  if (input.empty()) {
    return std::string("{\"available\":true,\"engine\":\"") + kEngine + "\",\"recognizer\":" + [&] { std::string s; appendJsonString(s, recognizerName); return s; }() + ",\"language\":\"" + kLanguage + "\",\"lines\":[]}";
  }

  auto started = std::chrono::steady_clock::now();
  Inking::InkStrokeBuilder builder;
  Inking::InkStrokeContainer strokes;
  winrt::Windows::Foundation::Numerics::float3x2 identity = winrt::Windows::Foundation::Numerics::float3x2::identity();
  std::vector<std::vector<Inking::InkPoint>> built;
  std::vector<size_t> sourceIndex;
  for (size_t i = 0; i < input.size(); i++) {
    const InkStrokeData& s = input[i];
    std::vector<Inking::InkPoint> points;
    points.reserve(s.x.size() + 1);
    for (size_t p = 0; p < s.x.size(); p++) {
      uint64_t micros = (uint64_t)((s.start + s.t[p]) * 1000.0);
      points.emplace_back(winrt::Windows::Foundation::Point{(float)s.x[p], (float)s.y[p]}, (float)s.pressure[p], 0.0f, 0.0f, micros);
    }
    // A dot (a tap, the dot of an i): the builder wants a segment, so give it two identical points.
    if (points.size() == 1) points.push_back(points[0]);
    try {
      strokes.AddStroke(builder.CreateStrokeFromInkPoints(points, identity));
      sourceIndex.push_back(i);
    } catch (winrt::hresult_error const&) {
      // A stroke the builder refuses is left out; its index simply never appears in a line.
    }
  }
  std::unordered_map<uint32_t, size_t> indexById;
  {
    size_t k = 0;
    for (auto const& stroke : strokes.GetStrokes()) {
      if (k < sourceIndex.size()) indexById[stroke.Id()] = sourceIndex[k];
      k++;
    }
  }

  auto results = container.RecognizeAsync(strokes, Inking::InkRecognitionTarget::All).get();

  struct Line { std::string text; Rect bounds; std::vector<size_t> strokes; };
  std::vector<Line> lines;
  for (auto const& result : results) {
    auto candidates = result.GetTextCandidates();
    if (candidates.Size() == 0) continue;
    std::string word = narrow(std::wstring(candidates.GetAt(0)));
    if (word.empty()) continue;
    float top = 3.4e38f, bottom = -3.4e38f;
    std::vector<size_t> ids;
    for (auto const& stroke : result.GetStrokes()) {
      auto box = stroke.BoundingRect();
      top = std::min(top, box.Y);
      bottom = std::max(bottom, box.Y + box.Height);
      auto found = indexById.find(stroke.Id());
      if (found != indexById.end()) ids.push_back(found->second);
    }
    if (top > bottom) { top = bottom = 0; }
    bool sameLine = false;
    if (!lines.empty()) {
      Rect& current = lines.back().bounds;
      float overlap = std::min(current.bottom, bottom) - std::max(current.top, top);
      float smaller = std::min(current.bottom - current.top, bottom - top);
      sameLine = overlap > 0 && (smaller <= 0 || overlap >= 0.5f * smaller);
    }
    if (!sameLine) {
      lines.push_back(Line{word, Rect{top, bottom}, ids});
      continue;
    }
    Line& line = lines.back();
    line.text += " " + word;
    line.bounds.top = std::min(line.bounds.top, top);
    line.bounds.bottom = std::max(line.bounds.bottom, bottom);
    line.strokes.insert(line.strokes.end(), ids.begin(), ids.end());
  }
  double ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started).count();

  std::string out = std::string("{\"available\":true,\"engine\":\"") + kEngine + "\",\"recognizer\":";
  appendJsonString(out, recognizerName);
  out += std::string(",\"language\":\"") + kLanguage + "\",\"recognizeMs\":";
  appendNumber(out, ms, "%.0f");
  out += ",\"lines\":[";
  for (size_t i = 0; i < lines.size(); i++) {
    if (i) out.push_back(',');
    std::sort(lines[i].strokes.begin(), lines[i].strokes.end());
    lines[i].strokes.erase(std::unique(lines[i].strokes.begin(), lines[i].strokes.end()), lines[i].strokes.end());
    out += "{\"text\":";
    appendJsonString(out, lines[i].text);
    out += ",\"strokeIndexes\":[";
    for (size_t k = 0; k < lines[i].strokes.size(); k++) {
      if (k) out.push_back(',');
      out += std::to_string(lines[i].strokes[k]);
    }
    out += "]}";
  }
  out += "]}";
  return out;
}

bool readAllStdin(std::string& out) {
  HANDLE in = GetStdHandle(STD_INPUT_HANDLE);
  if (in == INVALID_HANDLE_VALUE || in == nullptr) return false;
  char buffer[65536];
  for (;;) {
    DWORD got = 0;
    if (!ReadFile(in, buffer, sizeof buffer, &got, nullptr)) return GetLastError() == ERROR_BROKEN_PIPE;
    if (got == 0) return true;
    if (out.size() + got > kMaxRequestBytes) return false;
    out.append(buffer, got);
  }
}

// --- Parent side: spawn the worker ----------------------------------------------------------------------------------------------------------------

struct Handle {
  HANDLE h = nullptr;
  Handle() = default;
  explicit Handle(HANDLE value) : h(value) {}
  Handle(const Handle&) = delete;
  Handle& operator=(const Handle&) = delete;
  ~Handle() { close(); }
  void close() { if (h && h != INVALID_HANDLE_VALUE) CloseHandle(h); h = nullptr; }
  HANDLE release() { HANDLE v = h; h = nullptr; return v; }
};

bool runWorker(const std::string& request, std::string& response, Failure& err) {
  wchar_t exe[MAX_PATH * 2];
  DWORD n = GetModuleFileNameW(nullptr, exe, (DWORD)(sizeof exe / sizeof exe[0]));
  if (n == 0 || n >= sizeof exe / sizeof exe[0]) { err = win32Failure(GetLastError()); return false; }

  SECURITY_ATTRIBUTES inherit = {sizeof inherit, nullptr, TRUE};
  Handle inRead, inWrite, outRead, outWrite, nul;
  if (!CreatePipe(&inRead.h, &inWrite.h, &inherit, 1u << 20) || !CreatePipe(&outRead.h, &outWrite.h, &inherit, 1u << 20)) { err = win32Failure(GetLastError()); return false; }
  SetHandleInformation(inWrite.h, HANDLE_FLAG_INHERIT, 0);
  SetHandleInformation(outRead.h, HANDLE_FLAG_INHERIT, 0);
  nul.h = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, &inherit, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
  if (nul.h == INVALID_HANDLE_VALUE) { nul.h = nullptr; err = win32Failure(GetLastError()); return false; }

  HANDLE inheritList[3] = {inRead.h, outWrite.h, nul.h};
  SIZE_T attrSize = 0;
  InitializeProcThreadAttributeList(nullptr, 1, 0, &attrSize);
  std::vector<char> attrBuffer(attrSize);
  auto attrs = (LPPROC_THREAD_ATTRIBUTE_LIST)attrBuffer.data();
  if (!InitializeProcThreadAttributeList(attrs, 1, 0, &attrSize)) { err = win32Failure(GetLastError()); return false; }
  struct AttrGuard { LPPROC_THREAD_ATTRIBUTE_LIST list; ~AttrGuard() { DeleteProcThreadAttributeList(list); } } attrGuard{attrs};
  if (!UpdateProcThreadAttribute(attrs, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inheritList, sizeof inheritList, nullptr, nullptr)) { err = win32Failure(GetLastError()); return false; }

  STARTUPINFOEXW startup = {};
  startup.StartupInfo.cb = sizeof startup;
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
  startup.StartupInfo.hStdInput = inRead.h;
  startup.StartupInfo.hStdOutput = outWrite.h;
  startup.StartupInfo.hStdError = nul.h;
  startup.lpAttributeList = attrs;
  std::wstring command = L"\"" + std::wstring(exe, n) + L"\" --ink-recognize";
  PROCESS_INFORMATION info = {};
  if (!CreateProcessW(exe, &command[0], nullptr, nullptr, TRUE, EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_SUSPENDED, nullptr, nullptr, &startup.StartupInfo, &info)) {
    err = win32Failure(GetLastError());
    return false;
  }
  Handle process(info.hProcess), mainThread(info.hThread);
  // Kill-on-close job: the worker can never outlive this helper. A failure to assign (already in a restrictive job) is not fatal.
  Handle job(CreateJobObjectW(nullptr, nullptr));
  if (job.h) {
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    SetInformationJobObject(job.h, JobObjectExtendedLimitInformation, &limits, sizeof limits);
    AssignProcessToJobObject(job.h, process.h);
  }
  ResumeThread(mainThread.h);
  inRead.close();
  outWrite.close();
  nul.close();

  // The request goes in from a thread so the deadline below also covers a worker that never reads.
  HANDLE writePipe = inWrite.release();
  std::thread writer([&request, writePipe] {
    size_t offset = 0;
    while (offset < request.size()) {
      DWORD wrote = 0;
      DWORD chunk = (DWORD)std::min<size_t>(request.size() - offset, 1u << 16);
      if (!WriteFile(writePipe, request.data() + offset, chunk, &wrote, nullptr) || wrote == 0) break;
      offset += wrote;
    }
    CloseHandle(writePipe);
  });

  auto deadline = GetTickCount64() + kWorkerDeadlineMs;
  bool timedOut = false, tooLarge = false;
  char buffer[65536];
  for (;;) {
    DWORD available = 0;
    bool pipeOpen = PeekNamedPipe(outRead.h, nullptr, 0, nullptr, &available, nullptr) != 0;
    if (pipeOpen && available > 0) {
      DWORD got = 0;
      if (ReadFile(outRead.h, buffer, (DWORD)std::min<size_t>(sizeof buffer, available), &got, nullptr) && got > 0) {
        if (response.size() + got > kMaxResponseBytes) { tooLarge = true; break; }
        response.append(buffer, got);
      }
      continue;
    }
    if (!pipeOpen) break;  // the worker closed its end (exited)
    if (WaitForSingleObject(process.h, 0) == WAIT_OBJECT_0) {
      // Exited: one more pass drains whatever it wrote last.
      if (PeekNamedPipe(outRead.h, nullptr, 0, nullptr, &available, nullptr) && available > 0) continue;
      break;
    }
    if (GetTickCount64() > deadline) { timedOut = true; break; }
    Sleep(5);
  }
  if (timedOut || tooLarge) TerminateProcess(process.h, 1);
  WaitForSingleObject(process.h, 5000);
  writer.join();

  if (timedOut) { err = plainFailure("Ink recognition timed out."); return false; }
  if (tooLarge) { err = plainFailure("Ink recognition returned too much data."); return false; }
  DWORD exitCode = 0;
  if (!GetExitCodeProcess(process.h, &exitCode)) { err = win32Failure(GetLastError()); return false; }
  if (exitCode != 0) {
    // PD-229: any non-zero exit, an access violation included, is "engine unavailable".
    err = plainFailure("Ink recognition engine unavailable.");
    err.code = exitCode;
    err.hasCode = true;
    return false;
  }
  return true;
}

}  // namespace

bool handleRecognizeInk(const JsonValue* params, std::string& result, Failure& err) {
  std::vector<InkStrokeData> strokes;
  if (!parseStrokes(params, strokes)) { err = plainFailure("recognizeInk requires strokes within the documented bounds."); return false; }
  std::string response;
  if (!runWorker(serializeStrokes(strokes), response, err)) return false;
  JsonValue parsed;
  if (!parseJson(response, parsed) || parsed.kind != JsonValue::Object) { err = plainFailure("Ink recognition returned an unreadable answer."); return false; }
  result = response;
  return true;
}

// Worker entry point (`windows-sys.exe --ink-recognize`): one request on stdin, one result document on stdout, exit 0. Any other outcome is a non-zero exit.
int inkRecognizeWorkerMain() {
  _setmode(_fileno(stdout), _O_BINARY);
  try {
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
    ensureInkEnvironment();
    std::string text;
    if (!readAllStdin(text)) return 3;
    JsonValue request;
    std::vector<InkStrokeData> strokes;
    if (!parseJson(text, request) || !parseStrokes(&request, strokes)) return 3;
    std::string out = recognize(strokes);
    std::fwrite(out.data(), 1, out.size(), stdout);
    std::fflush(stdout);
    return 0;
  } catch (winrt::hresult_error const&) {
    return 5;
  } catch (...) {
    return 5;
  }
}

}  // namespace sys
