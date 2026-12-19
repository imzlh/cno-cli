cmake_minimum_required(VERSION 3.16)
project(cno-cli LANGUAGES C)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
include(ExternalProject)
include(CTest)

# Startup cost is dominated by decoding the embedded bytecode blob, which has no
# lazy path, so bundle size matters: minify by default in release builds.
if(CNO_RELEASE)
    set(_MINIFY_DEFAULT ON)
else()
    set(_MINIFY_DEFAULT OFF)
endif()
option(CNO_BUNDLE_MINIFY  "Minify the JS bundle"                   ${_MINIFY_DEFAULT})
option(CNO_WITH_BROTLI    "Enable native Brotli compression"      ON)
option(CNO_EMBED_EXT_H2 "Build the native HTTP/2 module into cno" OFF)
option(CNO_EMBED_EXT_QUIC "Build the native QUIC module into cno" OFF)
set(CJSC_PATH      "" CACHE FILEPATH "Pre-built host cjsc executable")
set(CNO_EXT_DIR    "" CACHE PATH     "Pre-built native extensions dir (.so/.dll)")
set(CNO_PREBUILT_BUNDLE "" CACHE FILEPATH "Host-generated JavaScript bundle; skips the Node/pnpm bundling step")

# ── Static extensions ─────────────────────────────────────────────────────────
set(_EXT_SRCS "")
set(_EXT_INCS "")
set(_EXT_LIBS "")
set(_EXT_NAMES "")
set(_EXT_INITS "")
set(_EXT_SAFE  "")
set(_EXT_USE   "")
set(_EXT_ESM   "")

macro(_cno_add_ext name init safe src inc)
    list(APPEND _EXT_SRCS  "${src}")
    list(APPEND _EXT_INCS  "${inc}")
    list(APPEND _EXT_NAMES "${name}")
    list(APPEND _EXT_INITS "${init}")
    list(APPEND _EXT_SAFE  "${safe}")
    list(APPEND _EXT_USE   "true")
    list(APPEND _EXT_ESM   "false")
endmacro()

if(CNO_EMBED_EXT_H2)
    include(cmake/cno-http2.cmake)
    list(APPEND _EXT_LIBS cno_nghttp2)
    _cno_add_ext("@cnojs/http/ext-h2" "h2_ns_init" "true"
        "${CMAKE_CURRENT_SOURCE_DIR}/http/ext-h2/http2.c"
        "${CMAKE_CURRENT_SOURCE_DIR}/http/ext-h2")
endif()

if(CNO_EMBED_EXT_QUIC)
    include(cmake/cno-quic.cmake)
    list(APPEND _EXT_LIBS cno_quic_transport)
    _cno_add_ext("@cnojs/quic" "qc_ns_init" "true"
        "${CMAKE_CURRENT_SOURCE_DIR}/ext-quic/native.c"
        "${CMAKE_CURRENT_SOURCE_DIR}/ext-quic")
endif()

if(_EXT_SRCS)
    set(CJS_EXTRA_SOURCES            "${_EXT_SRCS}"   CACHE INTERNAL "" FORCE)
    set(CJS_EXTRA_INCLUDE_DIRS       "${_EXT_INCS}"   CACHE INTERNAL "" FORCE)
    set(CJS_EXTRA_LIBS               "${_EXT_LIBS}"   CACHE INTERNAL "" FORCE)
    set(CJS_EXTRA_DEFINES            "CJS_STATIC_LINK" CACHE INTERNAL "" FORCE)
    set(CJS_EXTRA_MODULE_NAMES       "${_EXT_NAMES}"  CACHE INTERNAL "" FORCE)
    set(CJS_EXTRA_MODULE_INITS       "${_EXT_INITS}"  CACHE INTERNAL "" FORCE)
    set(CJS_EXTRA_MODULE_WORKER_SAFE "${_EXT_SAFE}"   CACHE INTERNAL "" FORCE)
    set(CJS_EXTRA_MODULE_USE         "${_EXT_USE}"    CACHE INTERNAL "" FORCE)
    set(CJS_EXTRA_MODULE_ESM         "${_EXT_ESM}"    CACHE INTERNAL "" FORCE)
    set(_CNO_GENERATED_EXTRA ON CACHE INTERNAL "" FORCE)
elseif(_CNO_GENERATED_EXTRA)
    foreach(_var IN ITEMS
            CJS_EXTRA_SOURCES CJS_EXTRA_INCLUDE_DIRS CJS_EXTRA_LIBS
            CJS_EXTRA_DEFINES CJS_EXTRA_MODULE_NAMES CJS_EXTRA_MODULE_INITS
            CJS_EXTRA_MODULE_WORKER_SAFE CJS_EXTRA_MODULE_USE
            CJS_EXTRA_MODULE_ESM)
        unset(${_var} CACHE)
    endforeach()
    set(_CNO_GENERATED_EXTRA OFF CACHE INTERNAL "" FORCE)
endif()

# ── Blob path — must be resolved before add_subdirectory(circu.js) ────────────
set(_BLOB_C "${CMAKE_CURRENT_BINARY_DIR}/cno_cli_blob.c")
set(_BLOB_H "${CMAKE_CURRENT_BINARY_DIR}/cno_cli_blob.h")
set(CJS_BLOB_C "${_BLOB_C}" CACHE INTERNAL
    "Generated .c file containing bytecode as C array (cjs_blob[])")

# ── circu.js ──────────────────────────────────────────────────────────────────
set(CJS_USE_SYMBOL_INTERNAL ON CACHE BOOL "" FORCE)
set(ENABLE_ASAN OFF CACHE BOOL "" FORCE)
if(WIN32)
    set(CJS_NODEAPI_HOST_MODULE_NAME "cno.exe")
endif()
if(NOT CNO_WITH_BROTLI)
    # circu.js discovers Brotli automatically. Normal empty variables suppress
    # its find_* calls, even when a previous configure cached system libraries.
    # Do not overwrite that cache: switching the option back on can reuse it.
    set(BROTLI_INCLUDE_DIR "")
    set(BROTLIENC_LIBRARY "")
    set(BROTLIDEC_LIBRARY "")
endif()
add_subdirectory(circu.js)

if(COMMAND _cno_link_static_dependency_closure)
    _cno_link_static_dependency_closure()
endif()

if(BUILD_TESTING AND (CNO_EMBED_EXT_H2 OR CNO_EMBED_EXT_QUIC))
    add_executable(protocol_runtime_test tests/native/protocol_runtime.c)
    target_link_libraries(protocol_runtime_test PRIVATE libcjs qjs uv_a)
    set_target_properties(protocol_runtime_test PROPERTIES C_STANDARD 11 C_STANDARD_REQUIRED ON)
    if(MSVC)
        target_compile_options(protocol_runtime_test PRIVATE /experimental:c11atomics)
    endif()
    if(WIN32)
        # vcpkg's applocal deployment runs for cjs-cli, while ctest launches
        # this executable from the top-level build directory.  Mirror those
        # runtime DLLs beside the test before it is run.
        add_dependencies(protocol_runtime_test cjs-cli)
        add_custom_command(TARGET protocol_runtime_test POST_BUILD
            COMMAND "${CMAKE_COMMAND}"
                "-DSRC_DIR=$<TARGET_FILE_DIR:cjs-cli>"
                "-DDST_DIR=$<TARGET_FILE_DIR:protocol_runtime_test>"
                -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/stage_dlls.cmake"
            COMMENT "Stage protocol runtime DLLs")
    endif()
    if(CNO_EMBED_EXT_H2)
        target_compile_definitions(protocol_runtime_test PRIVATE TEST_HTTP2)
    endif()
    if(CNO_EMBED_EXT_QUIC)
        target_compile_definitions(protocol_runtime_test PRIVATE TEST_QUIC)
    endif()
    add_test(NAME protocol_runtime_test COMMAND protocol_runtime_test)
    set_tests_properties(protocol_runtime_test PROPERTIES TIMEOUT 30)
endif()
if(TARGET cjsc AND NOT CMAKE_CROSSCOMPILING AND NOT CJSC_PATH)
    set_target_properties(cjsc PROPERTIES EXCLUDE_FROM_ALL FALSE)
endif()

# ── JS toolchain ──────────────────────────────────────────────────────────────
if(NOT CNO_PREBUILT_BUNDLE)
    if(PNPM_EXE AND NOT EXISTS "${PNPM_EXE}")
        message(STATUS "[cno] pnpm path no longer exists; searching PATH again: ${PNPM_EXE}")
        unset(PNPM_EXE CACHE)
        unset(PNPM_EXE)
    endif()
    find_program(PNPM_EXE NAMES pnpm.cmd pnpm)
    if(NOT PNPM_EXE)
        message(FATAL_ERROR "pnpm not found — install pnpm first.")
    endif()
endif()

if(CJSC_PATH)
    if(NOT EXISTS "${CJSC_PATH}")
        message(FATAL_ERROR "CJSC_PATH does not exist: ${CJSC_PATH}")
    endif()
    set(_CJSC_EXE "${CJSC_PATH}")
    set(_CJSC_DEP "")
else()
    if(CMAKE_CROSSCOMPILING)
        find_program(_CJSC_HOST_CC NAMES gcc clang cc)
        find_program(_CJSC_HOST_NINJA NAMES ninja ninja-build)
        if(_CJSC_HOST_CC AND _CJSC_HOST_NINJA)
            set(_CJSC_HOST_BUILD_DIR "${CMAKE_CURRENT_BINARY_DIR}/host-cjsc")
            set(_CJSC_HOST_BIN_DIR "${_CJSC_HOST_BUILD_DIR}/bin")
            if(CMAKE_HOST_WIN32)
                set(_CJSC_HOST_EXE "${_CJSC_HOST_BIN_DIR}/cjsc.exe")
            else()
                set(_CJSC_HOST_EXE "${_CJSC_HOST_BIN_DIR}/cjsc")
            endif()
            ExternalProject_Add(cno-host-cjsc
                SOURCE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/circu.js"
                BINARY_DIR "${_CJSC_HOST_BUILD_DIR}"
                CMAKE_GENERATOR Ninja
                CMAKE_CACHE_ARGS
                    -DCMAKE_C_COMPILER:FILEPATH=${_CJSC_HOST_CC}
                    -DCMAKE_BUILD_TYPE:STRING=Release
                    -DENABLE_ASAN:BOOL=OFF
                    -DBUILD_SHARED_LIBS:BOOL=OFF
                    -DCMAKE_RUNTIME_OUTPUT_DIRECTORY:PATH=${_CJSC_HOST_BIN_DIR}
                    -DCMAKE_ARCHIVE_OUTPUT_DIRECTORY:PATH=${_CJSC_HOST_BUILD_DIR}/lib
                    -DCMAKE_LIBRARY_OUTPUT_DIRECTORY:PATH=${_CJSC_HOST_BUILD_DIR}/lib
                BUILD_COMMAND "${CMAKE_COMMAND}" --build "<BINARY_DIR>" --target cjsc
                INSTALL_COMMAND ""
                BUILD_BYPRODUCTS "${_CJSC_HOST_EXE}"
            )
            set(_CJSC_EXE "${_CJSC_HOST_EXE}")
            set(_CJSC_DEP cno-host-cjsc)
            message(STATUS "[cno] cross-compiling with host build: ${_CJSC_HOST_CC}")
        else()
            find_program(_CJSC_EXE NAMES cjsc)
            if(_CJSC_EXE)
                message(STATUS "[cno] cross-compiling with PATH cjsc: ${_CJSC_EXE}")
                set(_CJSC_DEP "")
            else()
                message(FATAL_ERROR
                    "Cross-compiling requires one of:\n"
                    "  - -DCJSC_PATH=/abs/path/to/host/cjsc\n"
                    "  - a host gcc/clang/cc plus Ninja to build cjsc from circu.js\n"
                    "  - a cjsc executable in PATH")
            endif()
        endif()
    else()
        set(_CJSC_EXE "$<TARGET_FILE:cjsc>")
        set(_CJSC_DEP cjsc)
    endif()
endif()

# pnpm install
# here we comment out due to some unexpected warnings
# set(_NM_STAMP "${CMAKE_CURRENT_BINARY_DIR}/.pnpm-installed")
# add_custom_command(
#     OUTPUT  "${_NM_STAMP}"
#     COMMAND "${PNPM_EXE}" install --frozen-lockfile=false
#     COMMAND "${CMAKE_COMMAND}" -E touch "${_NM_STAMP}"
#     DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/package.json"
#     WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
#     COMMENT "pnpm install"
#     VERBATIM)
# add_custom_target(cno-pnpm-install DEPENDS "${_NM_STAMP}")

# esbuild bundle
if(CNO_PREBUILT_BUNDLE)
    get_filename_component(_CLI_BUNDLE "${CNO_PREBUILT_BUNDLE}" ABSOLUTE
        BASE_DIR "${CMAKE_CURRENT_SOURCE_DIR}")
    if(NOT EXISTS "${_CLI_BUNDLE}")
        message(FATAL_ERROR "CNO_PREBUILT_BUNDLE does not exist: ${_CLI_BUNDLE}")
    endif()
    message(STATUS "[cno] using host-generated JavaScript bundle: ${_CLI_BUNDLE}")
else()
set(_CLI_BUNDLE    "${CMAKE_CURRENT_SOURCE_DIR}/dist/cno-cli.js")
set(_BUNDLE_SCRIPT "bundle:js")
if(CNO_BUNDLE_MINIFY)
    set(_BUNDLE_SCRIPT "bundle:js:min")
    set(_CLI_BUNDLE    "${CMAKE_CURRENT_SOURCE_DIR}/dist/cno-cli.min.js")
endif()

file(GLOB_RECURSE _CLI_SRCS CONFIGURE_DEPENDS
    "${CMAKE_CURRENT_SOURCE_DIR}/src/*.ts"
    "${CMAKE_CURRENT_SOURCE_DIR}/cts/src/*.ts"
    "${CMAKE_CURRENT_SOURCE_DIR}/cts/deps/sucrase/src/*.ts"
    "${CMAKE_CURRENT_SOURCE_DIR}/cno/src/*.ts"
    "${CMAKE_CURRENT_SOURCE_DIR}/http/src/*.ts")
# Bun implementations are installed as TypeScript and transformed on demand,
# like the Node polyfills. Only the tiny lazy injector belongs in the CLI blob.
list(FILTER _CLI_SRCS EXCLUDE REGEX "/cno/src/bun/")
list(APPEND _CLI_SRCS
    "${CMAKE_CURRENT_SOURCE_DIR}/cno/src/bun/_internal/inject.ts")
set(_POLYFILL_REVISION_FILE "${CMAKE_CURRENT_BINARY_DIR}/cno-polyfill-revision.txt")
add_custom_target(cno-polyfill-revision
    COMMAND "${CMAKE_COMMAND}"
        "-DCNO_SOURCE_DIR=${CMAKE_CURRENT_SOURCE_DIR}/cno"
        "-DREVISION_FILE=${_POLYFILL_REVISION_FILE}"
        -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/polyfill_revision.cmake"
    BYPRODUCTS "${_POLYFILL_REVISION_FILE}"
    VERBATIM)
set(_CLI_BUNDLE_DEPS
    ${_CLI_SRCS}
    cno-polyfill-revision "${_POLYFILL_REVISION_FILE}"
    "${CMAKE_CURRENT_SOURCE_DIR}/scripts/bundle.mjs"
    "${CMAKE_CURRENT_SOURCE_DIR}/cts/scripts/compiler-revision.mjs"
    "${CMAKE_CURRENT_SOURCE_DIR}/package.json"
    "${CMAKE_CURRENT_SOURCE_DIR}/cts/package.json"
    "${CMAKE_CURRENT_SOURCE_DIR}/cts/deps/sucrase/package.json"
    "${CMAKE_CURRENT_SOURCE_DIR}/cno/package.json"
    "${CMAKE_CURRENT_SOURCE_DIR}/http/package.json")
# Each package scope can affect resolution or provide its own installed dependencies.
foreach(_CLI_LOCKFILE IN ITEMS
        "pnpm-lock.yaml" "cts/pnpm-lock.yaml" "cts/deps/sucrase/pnpm-lock.yaml"
        "cno/pnpm-lock.yaml" "http/pnpm-lock.yaml")
    if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/${_CLI_LOCKFILE}")
        list(APPEND _CLI_BUNDLE_DEPS "${CMAKE_CURRENT_SOURCE_DIR}/${_CLI_LOCKFILE}")
    endif()
endforeach()
add_custom_command(
    OUTPUT  "${_CLI_BUNDLE}"
    COMMAND "${PNPM_EXE}" run "${_BUNDLE_SCRIPT}"
    DEPENDS ${_CLI_BUNDLE_DEPS}
    WORKING_DIRECTORY "${CMAKE_CURRENT_SOURCE_DIR}"
    COMMENT "bundle → ${_CLI_BUNDLE}"
    VERBATIM)
endif()
add_custom_target(cno-cli-bundle DEPENDS "${_CLI_BUNDLE}")

# cjsc → C source (bytecode as const uint8_t cjs_blob[])
# Debug info (pc→line maps) stays in the blob by default: dynamic import() from
# the core resolves its base against the calling function's filename, which
# STRIP_DEBUG erases, and core stack frames need positions to be strippable as
# internal. Size cost is ~340 KB on the minified bundle; opt in to stripping
# only when the archive is size-critical and loads no core-internal imports.
set(_STRIP_FLAG "-s")
if(CNO_STRIP_DEBUG)
    set(_STRIP_FLAG "-ss")
endif()
add_custom_command(
    OUTPUT  "${_BLOB_H}"
    COMMAND "${_CJSC_EXE}" -m -N cjs_blob -n "<core>" ${_STRIP_FLAG} -o "${_BLOB_H}" "${_CLI_BUNDLE}"
    DEPENDS ${_CJSC_DEP} cno-cli-bundle "${_CLI_BUNDLE}"
    COMMENT "cjsc → ${_BLOB_H}"
    VERBATIM)

file(WRITE "${_BLOB_C}" "#include \"cno_cli_blob.h\"\n")
add_custom_target(cno-blob DEPENDS "${_BLOB_H}")

# libcjs must not compile the blob until cno-blob produces the real .c file
add_dependencies(libcjs cno-blob)

# ── Stage ─────────────────────────────────────────────────────────────────────
set(_STAGE_DIR "${CMAKE_CURRENT_BINARY_DIR}/stage")
if(WIN32)
    set(_CNO_BIN "${_STAGE_DIR}/cno.exe")
else()
    set(_CNO_BIN "${_STAGE_DIR}/cno")
endif()

add_custom_command(
    OUTPUT  "${_CNO_BIN}"
    COMMAND "${CMAKE_COMMAND}" -E make_directory "${_STAGE_DIR}/lib" "${_STAGE_DIR}/ext"
    COMMAND "${CMAKE_COMMAND}" -E copy "$<TARGET_FILE:cjs-cli>" "${_CNO_BIN}"
    DEPENDS cjs-cli
    COMMENT "Stage cno → ${_STAGE_DIR}"
    VERBATIM)

# Mirror runtime DLLs from cjs-cli output dir (Windows only)
set(_DLL_STAMP "${_STAGE_DIR}/.dlls.stamp")
if(WIN32)
    add_custom_command(
        OUTPUT  "${_DLL_STAMP}"
        COMMAND "${CMAKE_COMMAND}"
                "-DSRC_DIR=$<TARGET_FILE_DIR:cjs-cli>"
                "-DDST_DIR=${_STAGE_DIR}"
                -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/stage_dlls.cmake"
        COMMAND "${CMAKE_COMMAND}" -E touch "${_DLL_STAMP}"
        DEPENDS "${_CNO_BIN}"
        COMMENT "Stage runtime DLLs"
        VERBATIM)
    set(_NODEAPI_HOST_BIN "${_STAGE_DIR}/lib/cno/node.exe")
    add_custom_command(
        OUTPUT "${_NODEAPI_HOST_BIN}"
        COMMAND "${CMAKE_COMMAND}" -E make_directory "${_STAGE_DIR}/lib/cno"
        COMMAND "${CMAKE_COMMAND}" -E copy_if_different
                "$<TARGET_FILE:cno-nodeapi-host>" "${_NODEAPI_HOST_BIN}"
        DEPENDS cno-nodeapi-host
        COMMENT "Stage private Node-API host shim"
        VERBATIM)
else()
    set(_NODEAPI_HOST_BIN "")
    add_custom_command(
        OUTPUT  "${_DLL_STAMP}"
        COMMAND "${CMAKE_COMMAND}" -E touch "${_DLL_STAMP}"
        DEPENDS "${_CNO_BIN}"
        VERBATIM)
endif()

# Stage pre-built shared extensions (CNO_EXT_DIR)
set(_STAGED_EXTS "")
if(CNO_EXT_DIR AND EXISTS "${CNO_EXT_DIR}")
    file(GLOB _EXT_INPUTS CONFIGURE_DEPENDS "${CNO_EXT_DIR}/*${CMAKE_SHARED_LIBRARY_SUFFIX}")
    foreach(_f IN LISTS _EXT_INPUTS)
        get_filename_component(_name "${_f}" NAME)
        set(_dest "${_STAGE_DIR}/ext/${_name}")
        add_custom_command(
            OUTPUT  "${_dest}"
            COMMAND "${CMAKE_COMMAND}" -E make_directory "${_STAGE_DIR}/ext"
            COMMAND "${CMAKE_COMMAND}" -E copy_if_different "${_f}" "${_dest}"
            DEPENDS "${_f}"
            COMMENT "Stage ext/${_name}"
            VERBATIM)
        list(APPEND _STAGED_EXTS "${_dest}")
    endforeach()
endif()

# ── Umbrella target ───────────────────────────────────────────────────────────
add_custom_target(cno ALL
    DEPENDS "${_DLL_STAMP}" ${_NODEAPI_HOST_BIN} ${_STAGED_EXTS}
    COMMENT "cno staged at ${_STAGE_DIR}")

# ── Install ───────────────────────────────────────────────────────────────────
include(GNUInstallDirs)
install(PROGRAMS "${_CNO_BIN}" DESTINATION "${CMAKE_INSTALL_BINDIR}")
install(DIRECTORY "${_STAGE_DIR}/ext/"
        DESTINATION "${CMAKE_INSTALL_LIBDIR}/cno/ext"
        FILES_MATCHING PATTERN "*${CMAKE_SHARED_LIBRARY_SUFFIX}")
if(WIN32)
    install(DIRECTORY "${_STAGE_DIR}/"
            DESTINATION "${CMAKE_INSTALL_BINDIR}"
            FILES_MATCHING PATTERN "*.dll")
    install(FILES "${_NODEAPI_HOST_BIN}" DESTINATION "${CMAKE_INSTALL_LIBDIR}/cno")
endif()

# ── Status ────────────────────────────────────────────────────────────────────
if(CNO_EXT_DIR AND EXISTS "${CNO_EXT_DIR}")
    list(LENGTH _STAGED_EXTS _n)
    set(_ext_info "${CNO_EXT_DIR} (${_n} file(s))")
else()
    set(_ext_info "<none>")
endif()
message(STATUS "")
message(STATUS "[cno] stage=${_STAGE_DIR}")
message(STATUS "[cno] blob=${_BLOB_C}")
message(STATUS "[cno] release=${CNO_RELEASE}  h2=${CNO_EMBED_EXT_H2}  quic=${CNO_EMBED_EXT_QUIC}")
message(STATUS "[cno] ext_dir=${_ext_info}")
message(STATUS "")
