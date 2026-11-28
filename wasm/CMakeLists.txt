set(ORCA_WASM_MAXIMUM_MEMORY "4GB" CACHE STRING "Maximum WebAssembly linear memory for wasm runtimes")

add_subdirectory(spike)
add_subdirectory(engine)

option(ORCA_WASM_PREVIEW "Build wasm preview" OFF)
if (ORCA_WASM_PREVIEW)
    add_subdirectory(preview)
endif ()
