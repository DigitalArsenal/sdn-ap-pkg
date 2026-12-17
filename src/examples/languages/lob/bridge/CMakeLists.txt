# Copyright 2026 Edgesource Corporation
# SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
#
# lobster-wasmedge: Lobster (console build, JIT) with one more builtin group, wasmedge.*,
# registered through Lobster's native C++ interface and backed by WasmEdge's C API.
# LOBSTER_DIR is a Lobster checkout (v2026.8); WASMEDGE_DIR holds WasmEdge 0.16.4.
cmake_minimum_required(VERSION 3.16)
project(lobster_wasmedge C CXX)
set(CMAKE_CXX_STANDARD 20)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()
set(L "${LOBSTER_DIR}/dev")
set(LOBSTER_SRCS
  ${L}/src/builtindoc.cpp ${L}/src/builtins.cpp ${L}/src/compiler.cpp ${L}/src/file.cpp
  ${L}/src/lobsterreader.cpp ${L}/src/pakfile.cpp ${L}/src/platform.cpp ${L}/src/simplex.cpp
  ${L}/src/stdafx.cpp ${L}/src/vm.cpp ${L}/src/vmdata.cpp ${L}/src/tccbind.cpp ${L}/src/mirbind.cpp)
file(GLOB_RECURSE FLATBUFFERS_SRCS "${L}/external/flatbuffers/*.cpp")
set(JIT_SRCS ${L}/external/libtcc/libtcc.c ${L}/external/mir/mir.c ${L}/external/mir/mir-gen.c ${L}/external/mir/c2mir/c2mir.c)
set_source_files_properties(${FLATBUFFERS_SRCS} ${JIT_SRCS} PROPERTIES COMPILE_FLAGS "-w")
set_source_files_properties(${L}/external/mir/mir.c ${L}/external/mir/mir-gen.c ${L}/external/mir/c2mir/c2mir.c
                            PROPERTIES COMPILE_FLAGS "-w -std=gnu11")
add_definitions(-DLOBSTER_ENGINE=0 -DVM_JIT_MODE=1 -DSKIP_SDKS "-DGIT_COMMIT_INFOSTR=\"v2026.8 + wasmedge bridge\"")
set(CMAKE_CXX_FLAGS "${CMAKE_CXX_FLAGS} -Wall -Wno-switch -Wno-unused-value -Wno-multichar -fwrapv")
include_directories(${L}/include ${L}/src)
include_directories(SYSTEM ${L}/external/libtcc ${L}/external/mir ${L}/external/mir/c2mir ${WASMEDGE_DIR}/include
                    ${CMAKE_CURRENT_SOURCE_DIR}/../../cpp)
find_package(Threads)
add_executable(lobster-wasmedge ${LOBSTER_SRCS} ${FLATBUFFERS_SRCS} ${JIT_SRCS}
               ${CMAKE_BINARY_DIR}/lobster_main.cpp ${CMAKE_CURRENT_SOURCE_DIR}/wasmedge_builtins.cpp)
target_link_directories(lobster-wasmedge PRIVATE ${WASMEDGE_DIR}/lib)
target_link_libraries(lobster-wasmedge wasmedge ${CMAKE_THREAD_LIBS_INIT} ${CMAKE_DL_LIBS} m)
set_target_properties(lobster-wasmedge PROPERTIES BUILD_RPATH "${WASMEDGE_DIR}/lib")
if(APPLE)
  target_link_libraries(lobster-wasmedge "-framework CoreFoundation")
endif()
