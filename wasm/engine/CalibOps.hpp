#pragma once

#include <nlohmann/json.hpp>
#include "libslic3r/calib.hpp"

namespace Slic3r {
class Model;
class ModelObject;
class DynamicPrintConfig;
class PresetBundle;
}

namespace OrcaWasm {

// Calibration parameters under the argument names of setupCalibration.
Slic3r::Calib_Params read_calib_params(const nlohmann::json& args);
nlohmann::json calib_params_to_json(const Slic3r::Calib_Params& params);

nlohmann::json setupCalibration(
    Slic3r::Model& model,
    Slic3r::DynamicPrintConfig& options_override,
    Slic3r::PresetBundle& preset_bundle,
    Slic3r::Calib_Params& calib_params,
    const nlohmann::json& args,
    const std::string& resources_dir
);

// The PA pattern around one handle where it stands, as ModelObject::pa_pattern keeps it:
// [[print_z, G-code of the layer], ...].
std::string pa_pattern_blocks(
    const Slic3r::ModelObject& handle,
    const Slic3r::DynamicPrintConfig& config,
    bool is_bbl,
    const Slic3r::Calib_Params& params,
    const Slic3r::Vec3d& origin
);

} // namespace OrcaWasm
