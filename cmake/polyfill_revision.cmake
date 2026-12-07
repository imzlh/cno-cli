if(DEFINED ENV{CNO_POLYFILL_REVISION})
    set(_revision "$ENV{CNO_POLYFILL_REVISION}")
else()
    if(NOT EXISTS "${CNO_SOURCE_DIR}/.git")
        message(FATAL_ERROR "Cannot identify the cno revision: initialize the cno submodule or set CNO_POLYFILL_REVISION to its full commit SHA")
    endif()
    find_package(Git QUIET REQUIRED)
    execute_process(
        COMMAND "${GIT_EXECUTABLE}" -C "${CNO_SOURCE_DIR}" rev-parse --verify HEAD
        RESULT_VARIABLE _result
        OUTPUT_VARIABLE _revision
        ERROR_VARIABLE _error
        OUTPUT_STRIP_TRAILING_WHITESPACE)
    if(NOT _result STREQUAL "0")
        message(FATAL_ERROR "Cannot identify the cno revision: ${_error}")
    endif()
endif()

string(LENGTH "${_revision}" _length)
if(NOT _length EQUAL 40 OR NOT _revision MATCHES "^[0-9a-fA-F]+$")
    message(FATAL_ERROR "CNO_POLYFILL_REVISION must be a full 40-character Git commit SHA")
endif()
string(TOLOWER "${_revision}" _revision)
set(_revision "${_revision}\n")
set(_previous "")
if(EXISTS "${REVISION_FILE}")
    file(READ "${REVISION_FILE}" _previous)
endif()
if(NOT _previous STREQUAL _revision)
    file(WRITE "${REVISION_FILE}" "${_revision}")
endif()
