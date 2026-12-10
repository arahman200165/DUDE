# Visual-diff oracle: compile google/ink's stroke core (types, color, geometry, brush, strokes) to WASM with plain CMake + Emscripten.
# No Bazel. Dependencies: Abseil (source) and libtess2 (source). Everything else is in-tree.
cmake_minimum_required(VERSION 3.16)
project(ink_wasm C CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(ABSL_PROPAGATE_CXX_STD ON)
set(ABSL_BUILD_TESTING OFF)
set(ABSL_ENABLE_INSTALL OFF)
set(ABSL_USE_GOOGLETEST_HEAD OFF)
add_subdirectory(abseil abseil-build EXCLUDE_FROM_ALL)

file(GLOB_RECURSE INK_SRCS CONFIGURE_DEPENDS
  ink/ink/types/*.cc ink/ink/color/*.cc ink/ink/geometry/*.cc ink/ink/brush/*.cc ink/ink/strokes/*.cc)
list(FILTER INK_SRCS EXCLUDE REGEX "(_test|_benchmark|_test_helpers|_test_params|fuzz_domains|type_matchers|test_matchers|recorded_test_inputs|synthetic_test_inputs)\\.cc$|/jni/|/testdata/")

file(GLOB TESS_SRCS libtess2/Source/*.c)
file(MAKE_DIRECTORY ${CMAKE_BINARY_DIR}/tessinc/libtess2)
file(COPY libtess2/Include/tesselator.h DESTINATION ${CMAKE_BINARY_DIR}/tessinc/libtess2)

add_executable(ink_wasm ink_wasm.cc ${INK_SRCS} ${TESS_SRCS})
target_include_directories(ink_wasm PRIVATE ink ${CMAKE_BINARY_DIR}/tessinc libtess2/Include libtess2/Source)
set(INK_OPT "-Os" CACHE STRING "optimisation flags (semicolon separated list)")
string(REPLACE ";" " " INK_OPT_STR "${INK_OPT}")
target_compile_options(ink_wasm PRIVATE ${INK_OPT} -fno-exceptions -Wno-deprecated-declarations)
target_link_libraries(ink_wasm PRIVATE
  absl::status absl::status_builder absl::status_macros absl::statusor absl::strings absl::str_format absl::span absl::inlined_vector
  absl::flat_hash_map absl::flat_hash_set absl::btree absl::log absl::check absl::time absl::synchronization
  absl::hash absl::algorithm_container absl::function_ref absl::any_invocable absl::cleanup absl::bits absl::overload)
set_target_properties(ink_wasm PROPERTIES LINK_FLAGS
  "${INK_OPT_STR} -sMODULARIZE=1 -sEXPORT_NAME=createInk -sSINGLE_FILE=0 -sALLOW_MEMORY_GROWTH=1 -sENVIRONMENT=node,web,worker -sFILESYSTEM=0 -sEXPORTED_FUNCTIONS=_ink_run,_ink_buf,_malloc,_free -sEXPORTED_RUNTIME_METHODS=HEAPF32,HEAPU8 -sSTACK_SIZE=1048576")
