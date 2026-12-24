#include <unordered_set>
#include "Engine.hpp"
#include "ConfigRules.hpp"
#include "ProjectOps.hpp"
#include "ObjectOps.hpp"
#include "PlateOps.hpp"
#include "PaintOps.hpp"
#include "PaintToolsOps.hpp"
#include "LayerHeightOps.hpp"
#include "TextOps.hpp"
#include "EditOps.hpp"
#include "SvgOps.hpp"
#include "BrimEarsOps.hpp"
#include "CutOps.hpp"
#include "CalibOps.hpp"
#include "RepairOps.hpp"
#include "CutConnectorOps.hpp"
#include "LayerEventOps.hpp"
#include "MeasureOps.hpp"
#include "libslic3r/Arrange.hpp"
#include "libslic3r/TriangleMeshSlicer.hpp"
#include "libslic3r/ClipperUtils.hpp"

#include "libslic3r/libslic3r.h"
#include "libslic3r/BoundingBox.hpp"
#include "libslic3r/BuildVolume.hpp"
#include "libslic3r/Layer.hpp"
#include "libslic3r/Config.hpp"
#include "libslic3r/Model.hpp"
#include "libslic3r/ModelArrange.hpp"
#include "libslic3r/Point.hpp"
#include "libslic3r/Print.hpp"
#include "libslic3r/PrintBase.hpp"
#include "libslic3r/PrintConfig.hpp"
#include "libslic3r/PresetBundle.hpp"
#include "libslic3r/Preset.hpp"
#include "libslic3r/AppConfig.hpp"
#include "libslic3r/Thread.hpp"
#include "libslic3r/Utils.hpp"
#include "libslic3r/GCode/GCodeProcessor.hpp"
#include "libslic3r/GCode/SeamPlacer.hpp"
#include "libslic3r/GCode/WipeTowerEstimate.hpp"
#include "libslic3r/Format/STL.hpp"
#include "libslic3r/Format/3mf.hpp"

#include <tbb/global_control.h>
#include <tbb/task_arena.h>

#include <boost/log/core.hpp>
#include <boost/log/trivial.hpp>
#include <boost/log/expressions.hpp>
#include <boost/algorithm/string/predicate.hpp>
#include <boost/format.hpp>

#include <nlohmann/json.hpp>

#include <algorithm>
#include <atomic>
#include <cfloat>
#include <cmath>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstring>
#include <deque>
#include <limits>
#include <filesystem>
#include <cstdio>
#include <fstream>
#include <iostream>
#include <mutex>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <sstream>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

using json = nlohmann::json;
using OrcaWeb::valid_numeric_option;
using OrcaWeb::fits_variants;

namespace {

// Legacy conversion runs explicitly once, before schema validation. The native
// deserializer still handles shortcuts, but must not migrate values a second time
// (some historical percentage/unit conversions are not idempotent).
struct CanonicalConfig : Slic3r::DynamicPrintConfig {
    void handle_legacy(Slic3r::t_config_option_key&, std::string&) const override {}
};

// The comments CalibPressureAdvancePattern::generate_custom_gcodes writes around each block (calib.cpp).
const std::string PATTERN_BEGIN = "; start pressure advance pattern for layer\n";
const std::string PATTERN_END = "; end pressure advance pattern for layer\n";

// A custom G-code without its whole PA pattern blocks, and those blocks. Half a block is the user's.
std::pair<std::string, std::vector<std::string>> split_pattern_blocks(const std::string& gcode) {
    std::string rest;
    std::vector<std::string> blocks;
    size_t done = 0;
    for (size_t end; (end = gcode.find(PATTERN_END, done)) != std::string::npos;) {
        const size_t stop = end + PATTERN_END.size();
        size_t begin = gcode.rfind(PATTERN_BEGIN, end);
        if (begin == std::string::npos || begin < done)
            begin = stop;
        else
            blocks.push_back(gcode.substr(begin, stop - begin));
        rest += gcode.substr(done, begin - done);
        done = stop;
    }
    rest += gcode.substr(done);
    return {rest, blocks};
}

// ModelObject::pa_pattern is [[print_z, G-code], ...]. Anything else in it is no block.
std::vector<std::pair<double, std::string>> read_pattern_mark(const std::string& mark) {
    std::vector<std::pair<double, std::string>> blocks;
    for (const json& block : json::parse(mark, nullptr, false))
        if (block.is_array() && block.size() == 2 && block[0].is_number() && block[1].is_string())
            blocks.emplace_back(block[0].get<double>(), block[1].get<std::string>());
    return blocks;
}

// Projects saved without the marks, by desktop or an earlier build, name the handles pa_pattern_*,
// and hold one block per handle in each layer, in the order of the objects.
void adopt_pattern_blocks(Slic3r::Model& model, const Slic3r::PlateDataPtrs& plates) {
    if (std::any_of(model.objects.begin(), model.objects.end(), [](const auto* object) { return !object->pa_pattern.empty(); }))
        return;
    for (const auto& [plate, info] : model.plates_custom_gcodes) {
        if (plate < 0 || static_cast<size_t>(plate) >= plates.size())
            continue;
        std::set<int> handles;
        for (const auto& [object, instance] : plates[plate]->objects_and_instances)
            if (model.objects[object]->name.rfind("pa_pattern_", 0) == 0)
                handles.insert(object);
        std::vector<json> marks(handles.size(), json::array());
        bool matched = true;
        for (const auto& item : info.gcodes) {
            const auto blocks = split_pattern_blocks(item.extra).second;
            if (blocks.empty())
                continue;
            matched = blocks.size() == handles.size();
            if (!matched)
                break;
            for (size_t i = 0; i < blocks.size(); ++i)
                marks[i].push_back({item.print_z, blocks[i]});
        }
        size_t i = 0;
        for (int object : handles) {
            if (matched && !marks[i].empty())
                model.objects[object]->pa_pattern = marks[i].dump();
            ++i;
        }
    }
}

Slic3r::DynamicPrintConfig normalize_options(const json& values, json& errors) {
    CanonicalConfig normalized;
    if (!values.is_object()) throw Slic3r::RuntimeError("Options must be an object");
    for (const auto& [original, value] : values.items()) {
        std::string key = original;
        std::string serialized;
        if (value.is_string()) serialized = value.get<std::string>();
        else if (value.is_number_float()) serialized = Slic3r::float_to_string_decimal_point(value.get<double>());
        else if (value.is_number()) serialized = value.dump();
        else if (value.is_boolean()) serialized = value.get<bool>() ? "1" : "0";
        else if (value.is_array()) {
            const auto* def = Slic3r::print_config_def.get(key);
            const char separator = def && def->type == Slic3r::coStrings ? ';' : ',';
            for (size_t i = 0; i < value.size(); ++i) {
                const auto& cell = value[i];
                if (i) serialized += separator;
                serialized += cell.is_string() ? cell.get<std::string>() : cell.dump();
            }
        }
        Slic3r::PrintConfigDef::handle_legacy(key, serialized);
        if (key.empty() || !Slic3r::print_config_def.has(key)) {
            errors.push_back({{"key", original}, {"error", "Unknown or retired option key"}, {"code", "unknown_key"}, {"fatal", false}});
            continue;
        }
        // An explicit canonical key wins even if its value is malformed; do not
        // hide that error by accepting the alias instead.
        if (key != original && values.contains(key)) continue;
        if (!value.is_primitive() || value.is_null()) {
            if (!value.is_array()) {
                errors.push_back({{"key", original}, {"error", "Unsupported value type"}, {"code", "unsupported_type"}, {"fatal", true}});
                continue;
            }
        }
        try {
            std::unique_ptr<Slic3r::ConfigOption> option(Slic3r::print_config_def.get(key)->create_empty_option());
            if (!valid_numeric_option(*option, serialized)) throw Slic3r::RuntimeError("Invalid numeric option value");
            normalized.set_deserialize_strict(key, serialized);
        } catch (const std::exception& e) {
            errors.push_back({{"key", original}, {"error", e.what()}, {"code", "invalid_value"}, {"fatal", true}});
        }
    }
    return normalized;
}

bool has_fatal_errors(const json& errors) {
    return std::any_of(errors.begin(), errors.end(), [](const json& error) { return error.value("fatal", false); });
}

bool is_slot_map(const std::string& key) {
    return key == "filament_map" || key == "filament_volume_map" || key == "filament_nozzle_map";
}

bool is_slot_selector(const std::string& key) {
    static const std::set<std::string> keys = {"outer_wall_filament_id", "inner_wall_filament_id",
        "sparse_infill_filament_id", "internal_solid_filament_id", "top_surface_filament_id",
        "bottom_surface_filament_id", "support_filament", "support_interface_filament", "wipe_tower_filament"};
    return keys.count(key) != 0;
}

int remap_slot_selector(int value, size_t slot) {
    if (value == int(slot + 1)) return 1;
    return value > int(slot + 1) ? value - 1 : value; // Default 0 stays Default.
}

template<class Config> void remap_slot_selectors(Config& config, size_t slot) {
    for (const auto& key : config.keys()) {
        if (!is_slot_selector(key)) continue;
        const auto* option = dynamic_cast<const Slic3r::ConfigOptionInt*>(config.option(key));
        if (option && remap_slot_selector(option->value, slot) != option->value)
            config.set_key_value(key, new Slic3r::ConfigOptionInt(remap_slot_selector(option->value, slot)));
    }
}

Slic3r::DynamicPrintConfig project_removed_slot(const Slic3r::DynamicPrintConfig& config,
                                               size_t count, size_t slot, bool filament_vectors) {
    auto projected = config;
    remap_slot_selectors(projected, slot);
    const auto& filament_keys = Slic3r::Preset::filament_options();
    for (const auto& key : config.keys()) {
        const bool map = is_slot_map(key);
        if (!map && (!filament_vectors || (key != "filament_colour" &&
            std::find(filament_keys.begin(), filament_keys.end(), key) == filament_keys.end()))) continue;
        auto* vector = dynamic_cast<Slic3r::ConfigOptionVectorBase*>(projected.option(key));
        if (!vector) continue;
        if (vector->size() < count || vector->size() % count != 0 || (map && vector->size() != count))
            throw Slic3r::RuntimeError("Invalid filament vector stride: " + key);
        const size_t stride = map ? 1 : vector->size() / count;
        const size_t remaining = vector->size() - stride;
        const auto* source = config.option(key);
        for (size_t i = slot * stride; i < remaining; ++i) vector->set_at(source, i, i + stride);
        vector->resize(remaining);
    }
    return projected;
}

json serialize_option_def(const Slic3r::ConfigOptionDef& def) {
    json j = json::object();

    std::string type_str;
    switch (def.type) {
    case Slic3r::coFloat:            type_str = "float"; break;
    case Slic3r::coFloats:           type_str = "floats"; break;
    case Slic3r::coInt:              type_str = "int"; break;
    case Slic3r::coInts:             type_str = "ints"; break;
    case Slic3r::coString:           type_str = "string"; break;
    case Slic3r::coStrings:          type_str = "strings"; break;
    case Slic3r::coPercent:          type_str = "percent"; break;
    case Slic3r::coPercents:         type_str = "percents"; break;
    case Slic3r::coFloatOrPercent:   type_str = "floatOrPercent"; break;
    case Slic3r::coFloatsOrPercents: type_str = "floatsOrPercents"; break;
    case Slic3r::coPoint:            type_str = "point"; break;
    case Slic3r::coPoints:           type_str = "points"; break;
    case Slic3r::coPoint3:           type_str = "point3"; break;
    case Slic3r::coBool:             type_str = "bool"; break;
    case Slic3r::coBools:            type_str = "bools"; break;
    case Slic3r::coEnum:             type_str = "enum"; break;
    case Slic3r::coEnums:            type_str = "enums"; break;
    case Slic3r::coPointsGroups:     type_str = "pointsGroups"; break;
    case Slic3r::coIntsGroups:       type_str = "intsGroups"; break;
    case Slic3r::coNone:             type_str = "none"; break;
    default:                         type_str = "unknown"; break;
    }
    j["type"] = type_str;

    if (!def.label.empty()) {
        j["label"] = def.label;
    }
    if (!def.full_label.empty()) {
        j["fullLabel"] = def.full_label;
    }
    if (!def.category.empty()) {
        j["category"] = def.category;
    }
    if (!def.tooltip.empty()) {
        j["tooltip"] = def.tooltip;
    }
    if (!def.sidetext.empty()) {
        j["sidetext"] = def.sidetext;
    }

    switch (def.mode) {
    case Slic3r::comAdvanced: j["mode"] = "advanced"; break;
    case Slic3r::comExpert:   j["mode"] = "expert"; break;
    case Slic3r::comDevelop:  j["mode"] = "develop"; break;
    case Slic3r::comSimple:
    default:                  j["mode"] = "simple"; break;
    }

    if (def.min > -FLT_MAX) {
        j["min"] = def.min;
    }
    if (def.max < FLT_MAX) {
        j["max"] = def.max;
    }

    if (def.default_value) {
        std::string serialized_default = def.default_value->serialize();
        if (!serialized_default.empty()) {
            j["default"] = serialized_default;
        }
    }

    if (!def.enum_values.empty()) {
        j["enumValues"] = def.enum_values;
    }
    if (!def.enum_labels.empty()) {
        j["enumLabels"] = def.enum_labels;
    }

    if (def.nullable) {
        j["nullable"] = true;
    }
    if (def.readonly) {
        j["readonly"] = true;
    }
    if (def.multiline) {
        j["multiline"] = true;
    }

    switch (def.gui_type) {
    case Slic3r::ConfigOptionDef::GUIType::i_enum_open:          j["guiType"] = "i_enum_open"; break;
    case Slic3r::ConfigOptionDef::GUIType::f_enum_open:          j["guiType"] = "f_enum_open"; break;
    case Slic3r::ConfigOptionDef::GUIType::color:                j["guiType"] = "color"; break;
    case Slic3r::ConfigOptionDef::GUIType::select_open:          j["guiType"] = "select_open"; break;
    case Slic3r::ConfigOptionDef::GUIType::slider:               j["guiType"] = "slider"; break;
    case Slic3r::ConfigOptionDef::GUIType::legend:               j["guiType"] = "legend"; break;
    case Slic3r::ConfigOptionDef::GUIType::one_string:           j["guiType"] = "one_string"; break;
    case Slic3r::ConfigOptionDef::GUIType::plugin_picker:        j["guiType"] = "plugin_picker"; break;
    case Slic3r::ConfigOptionDef::GUIType::plugin_config:        j["guiType"] = "plugin_config"; break;
    case Slic3r::ConfigOptionDef::GUIType::printer_agent_select: j["guiType"] = "printer_agent_select"; break;
    case Slic3r::ConfigOptionDef::GUIType::undefined:
    default:
        break;
    }

    if (!def.gui_flags.empty()) {
        j["guiFlags"] = def.gui_flags;
    }

    return j;
}


// Desktop's do_move, do_rotate, do_scale and do_mirror (GLCanvas3D.cpp): after a transform the
// instance drops to the bed. One the user sank stays down while its Z is left alone and it still
// reaches below the bed.
void settle_instance(Slic3r::ModelObject& object, Slic3r::ModelInstance& instance, bool was_sunk, double z_before) {
    object.invalidate_bounding_box();
    if (!object.auto_drop)
        return;
    const Slic3r::BoundingBoxf3 box = object.instance_bounding_box(instance);
    if (!box.defined || (was_sunk && box.min.z() < Slic3r::SINKING_Z_THRESHOLD &&
                         std::abs(instance.get_offset(Slic3r::Z) - z_before) < EPSILON))
        return;
    instance.set_offset(Slic3r::Z, instance.get_offset(Slic3r::Z) - box.min.z());
    object.invalidate_bounding_box();
}

Slic3r::Vec3d parse_vec3d(const json& j) {
    if (j.is_array() && j.size() >= 3) {
        return Slic3r::Vec3d(j[0].get<double>(), j[1].get<double>(), j[2].get<double>());
    } else if (j.is_object() && j.contains("x") && j.contains("y") && j.contains("z")) {
        return Slic3r::Vec3d(j["x"].get<double>(), j["y"].get<double>(), j["z"].get<double>());
    }
    throw Slic3r::RuntimeError("Expected 3D vector [x, y, z]");
}

// The rule of the app's Auto (wasm/app/src/prefs/slicingThreads.ts) and of PTHREAD_POOL_SIZE.
int automatic_threads()
{
    const int cores = int(std::thread::hardware_concurrency());
    const int hardware = cores > 0 ? cores : 4;
    return hardware < 12 ? std::min(hardware, 8) : 12;
}

// Without a limit, parallel code outside an arena starts a worker for every core. TBB applies the
// smallest of all live limits, so the process has one and replaces it to raise it.
// A slice runs in an arena no larger than the limit: name_tbb_thread_pool_threads_set_locale()
// waits for as many threads as its arena has.
void allow_threads(int count)
{
    static std::mutex mutex; // engines of one module share the limit
    static std::unique_ptr<tbb::global_control> limit;
    static int allowed = 0;
    std::lock_guard<std::mutex> lock(mutex);
    if (count <= allowed)
        return;
    // The new limit exists before the old one goes, so there is always one.
    limit = std::make_unique<tbb::global_control>(tbb::global_control::max_allowed_parallelism, size_t(count));
    allowed = count;
}

// Leaves printable what lies wholly on the plate and returns the names of the objects that cross its boundary.
std::vector<std::string> keep_instances_on_plate(Slic3r::Model& model, const Slic3r::DynamicPrintConfig& config,
                                                 int plate_index, size_t plate_count,
                                                 const std::function<void()>& throw_on_cancel);

// The printable flags of the model, put back when this goes out of scope.
class PrintableFlags {
public:
    explicit PrintableFlags(Slic3r::Model& model) {
        for (auto* object : model.objects) {
            m_objects.emplace_back(object, object->printable);
            for (auto* instance : object->instances)
                m_instances.emplace_back(instance, instance->printable);
        }
    }
    ~PrintableFlags() {
        for (const auto& [object, printable] : m_objects)
            object->printable = printable;
        for (const auto& [instance, printable] : m_instances)
            instance->printable = printable;
    }

private:
    std::vector<std::pair<Slic3r::ModelObject*, bool>>   m_objects;
    std::vector<std::pair<Slic3r::ModelInstance*, bool>> m_instances;
};

} // namespace

class Engine::Impl {
public:
    Impl();
    ~Impl();

    int submit(const std::string& op, const std::string& argsJson);
    std::string poll(int jobId);
    std::string progress();
    void cancel();

private:
    struct Job {
        int id;
        std::string op;
        std::string argsJson;
    };

    void worker_thread_loop();
    std::string execute_job(int jobId, const std::string& op, const std::string& argsJson);

    json op_init(const json& args);
    json op_loadVendors(const json& args);
    json op_listPresets(const json& args);
    json op_getCompatiblePresets(const json& args);
    json op_selectPresets(const json& args);
    json op_removeFilamentSlot(const json& args);
    json op_getConfig(const json& args);
    json op_getWipeTowerPreview(const json& args);
    json op_getPresetConfig(const json& args);
    json op_mergeFilamentPresets(const json& args);
    json op_getConfigDef(const json& args);
    json op_evaluateRules(const json& args);
    json op_setOptions(const json& args);
    json op_normalizeOptions(const json& args);
    void use_printer_columns(Slic3r::DynamicPrintConfig& options, const json& preset);
    json op_resolvePreset(const json& args);
    json op_setOption(const json& args);
    json op_getOption(const json& args);
    json op_resetOptions(const json& args);
    json op_loadModel(const json& args);
    json op_arrange(const json& args);
    json op_placeObjects(const json& args);
    json op_addModel(const json& args);
    json op_loadStepMesh(const json& args);
    json commit_loaded_model(Slic3r::Model&& loaded_model, const std::string& path, bool replace);
    json op_listObjects(const json& args);
    json op_getMesh(const json& args);
    json op_setInstanceTransform(const json& args);
    json op_deleteObject(const json& args);
    json op_moveObject(const json& args);
    json op_moveVolume(const json& args);
    json op_duplicateInstance(const json& args);
    json op_mirrorInstance(const json& args);
    json op_cloneObject(const json& args);
    json op_copySelection(const json& args);
    json op_pasteSelection(const json& args);
    json op_exportModel(const json& args);
    json op_openProject(const json& args);
    json op_saveProject(const json& args);
    json op_getObjectTree(const json& args);
    json op_addVolume(const json& args);
    json op_deleteVolume(const json& args);
    json op_renameObject(const json& args);
    json op_renameVolume(const json& args);
    json op_setObjectConfig(const json& args);
    json op_resetObjectConfig(const json& args);
    json op_setLayerRanges(const json& args);
    json op_setVolumeExtruder(const json& args);
    json op_mergeObjects(const json& args);
    json op_setVolumeType(const json& args);
    json op_listPlates(const json& args);
    json op_addPlate(const json& args);
    json op_duplicatePlate(const json& args);
    json op_deletePlate(const json& args);
    json op_setPlateConfig(const json& args);
    json op_getSupportPainting(const json& args);
    json op_setSupportPainting(const json& args);
    json op_clearSupportPainting(const json& args);
    json op_getSeamPainting(const json& args);
    json op_setSeamPainting(const json& args);
    json op_clearSeamPainting(const json& args);
    json op_setupCalibration(const json& args);
    json op_getCalibration(const json& args);
    json op_setCalibration(const json& args);
    json op_cutObject(const json& args);
    json op_parsePreset(const json& args);
    json op_cutObjectWithConnectors(const json& args);
    json op_getMeshHealth(const json& args);
    json op_checkMeshHealth(const json& args);
    json op_repairObject(const json& args);
    json op_repairMesh(const json& args);
    json op_paintStroke(const json& args);
    json op_getPaintOverlay(const json& args);
    json op_getPaintData(const json& args);
    json op_setPaintData(const json& args);
    json op_clearPaint(const json& args);
    json op_getLayerHeightProfile(const json& args);
    json op_setLayerHeightProfile(const json& args);
    json op_adaptiveLayerHeights(const json& args);
    json op_smoothLayerHeights(const json& args);
    json op_adjustLayerHeights(const json& args);
    json op_resetLayerHeights(const json& args);
    json op_getObjectLayers(const json& args);
    json op_addText(const json& args);
    json op_autoOrient(const json& args);
    json op_getPlanarFacets(const json& args);
    json op_placeOnFace(const json& args);
    json op_splitObject(const json& args);
    json op_splitVolume(const json& args);
    json op_simplifyVolume(const json& args);
    json op_meshBoolean(const json& args);
    json op_addSvg(const json& args);
    json op_updateSvg(const json& args);
    json op_getSvg(const json& args);
    json op_getBrimEars(const json& args);
    json op_setBrimEars(const json& args);
    json op_clearBrimEars(const json& args);

    json op_updateText(const json& args);
    json op_getText(const json& args);
    json op_getLayerEvents(const json& args);
    json op_setLayerEvents(const json& args);
    json op_clearLayerEvents(const json& args);
    Slic3r::DynamicPrintConfig layer_config() const;
    void reset_retained_print();
    void place_copies(const std::vector<const Slic3r::ModelInstance*>& copies);
    std::string op_slice(int jobId, const json& args);

    // Job queue
    std::atomic<int> m_next_job_id{1};
    std::mutex m_queue_mutex;
    std::condition_variable m_cv;
    std::deque<Job> m_queue;
    bool m_stop{false};

    // Results
    std::mutex m_results_mutex;
    std::unordered_map<int, std::string> m_results;

    // Worker thread
    std::thread m_engine_thread;

    // Progress and cancel
    std::mutex m_cancel_mutex;
    Slic3r::Print* m_current_print{nullptr};
    bool m_cancel_requested{false};
    int m_slice_jobs_queued_or_running{0};

    std::mutex m_progress_mutex;
    int m_progress_job_id{0};
    int m_progress_percent{0};
    std::string m_progress_text;

    // Slicing state (accessed exclusively on m_engine_thread)
    std::string m_resources_dir{"/resources"};
    std::string m_data_dir{"/data"};
    std::unique_ptr<Slic3r::PresetBundle> m_bundle;
    std::string m_selected_printer;
    std::string m_selected_process;
    std::vector<std::string> m_selected_filaments;
    Slic3r::DynamicPrintConfig m_options_override;
    // The settings as the user's project file had them; the web replays them into the override.
    Slic3r::DynamicPrintConfig m_project_values;
    std::set<std::string> m_saved_paths;
    Slic3r::Model m_model;
    Slic3r::Model m_clipboard;
    Slic3r::PlateDataPtrs m_plate_data;
    Slic3r::Calib_Params m_calib_params;
    // The calibration belongs to the objects setupCalibration made and to their copies
    // (ModelObject::calib_session), and goes when the last of them does.
    unsigned m_calib_session = 1;

    bool is_calibration_object(const Slic3r::ModelObject& object) const { return object.calib_session == m_calib_session; }
    bool has_calibration_objects() const {
        return std::any_of(m_model.objects.begin(), m_model.objects.end(), [this](const Slic3r::ModelObject* object) {
            return is_calibration_object(*object) && !object->instances.empty();
        });
    }
    void forget_calibration();
    void drop_orphaned_calibration();
    void follow_calibration(const std::map<size_t, std::pair<unsigned, std::string>>& marks_before);
    // A PA pattern prints through layer events: each plate has the blocks of the handles printing on
    // it. Returns whether a block that no handle owns was removed.
    bool place_pattern_blocks();

    struct RetainedSlot {
        Slic3r::Print print;
        int plate_index{-1};
        Slic3r::Vec3d plate_origin{Slic3r::Vec3d::Zero()};
        bool is_bbl{false};
        std::string export_path;
        std::uintmax_t export_size_bytes{0};
        double export_time_s{0.0};
        size_t export_layers{0};
        json    export_warnings = json::array();
        bool toolpath_outside{false};
        bool occupied{false};
        bool matches(int plate, const Slic3r::Vec3d& origin, bool bbl) const
        {
            return occupied && plate_index == plate && plate_origin.isApprox(origin) && is_bbl == bbl;
        }
        void reset()
        {
            print.clear();
            occupied = false;
            plate_index = -1;
            plate_origin = Slic3r::Vec3d::Zero();
            is_bbl = false;
            clear_export();
        }
        void clear_export()
        {
            export_path.clear();
            export_size_bytes = 0;
            export_time_s = 0.0;
            export_layers = 0;
            export_warnings = json::array();
            toolpath_outside = false;
        }
    };
    RetainedSlot m_slots[2];
    int m_active_slot{0};
    RetainedSlot& active_slot() { return m_slots[m_active_slot]; }
    RetainedSlot& inactive_slot() { return m_slots[1 - m_active_slot]; }
};

Engine::Impl::Impl() {
    allow_threads(automatic_threads());
    m_engine_thread = std::thread(&Impl::worker_thread_loop, this);
}

Engine::Impl::~Impl() {
    cancel();
    {
        std::lock_guard<std::mutex> lock(m_queue_mutex);
        m_stop = true;
    }
    m_cv.notify_one();
    if (m_engine_thread.joinable()) {
        m_engine_thread.join();
    }
    Slic3r::release_PlateData_list(m_plate_data);
}

int Engine::Impl::submit(const std::string& op, const std::string& argsJson) {
    int id = m_next_job_id.fetch_add(1);
    if (op == "slice") {
        std::lock_guard<std::mutex> lock(m_cancel_mutex);
        m_slice_jobs_queued_or_running++;
    }
    {
        std::lock_guard<std::mutex> lock(m_queue_mutex);
        m_queue.push_back({id, op, argsJson});
    }
    m_cv.notify_one();
    return id;
}

std::string Engine::Impl::poll(int jobId) {
    std::lock_guard<std::mutex> lock(m_results_mutex);
    auto it = m_results.find(jobId);
    if (it == m_results.end()) {
        return "";
    }
    std::string res = std::move(it->second);
    m_results.erase(it);
    return res;
}

std::string Engine::Impl::progress() {
    std::lock_guard<std::mutex> lock(m_progress_mutex);
    if (m_progress_job_id > 0) {
        return json{
            {"jobId", m_progress_job_id},
            {"percent", m_progress_percent},
            {"text", m_progress_text}
        }.dump();
    }
    return json{{"jobId", 0}}.dump();
}

void Engine::Impl::cancel() {
    std::lock_guard<std::mutex> lock(m_cancel_mutex);
    if (m_current_print) {
        m_current_print->cancel();
    } else if (m_slice_jobs_queued_or_running > 0) {
        m_cancel_requested = true;
    }
}

void Engine::Impl::worker_thread_loop() {
    Slic3r::save_main_thread_id();
    while (true) {
        Job job;
        {
            std::unique_lock<std::mutex> lock(m_queue_mutex);
            m_cv.wait(lock, [this] { return m_stop || !m_queue.empty(); });
            if (m_stop && m_queue.empty()) {
                break;
            }
            if (m_queue.empty()) {
                continue;
            }
            job = std::move(m_queue.front());
            m_queue.pop_front();
        }

        std::string result = execute_job(job.id, job.op, job.argsJson);
        {
            std::lock_guard<std::mutex> lock(m_results_mutex);
            m_results[job.id] = std::move(result);
        }
    }
}

std::string Engine::Impl::execute_job(int jobId, const std::string& op, const std::string& argsJson) {
    try {
        json args = json::object();
        if (!argsJson.empty()) {
            args = json::parse(argsJson);
        }
        drop_orphaned_calibration();
        if (op == "slice") {
            return op_slice(jobId, args);
        }

        // Cut, split and merge replace objects with new ones. A calibration goes along.
        std::map<size_t, std::pair<unsigned, std::string>> marks_before;
        if (op == "cutObject" || op == "cutObjectWithConnectors" || op == "splitObject" || op == "mergeObjects")
            for (const auto* object : m_model.objects)
                marks_before.emplace(object->id().id, std::make_pair(object->calib_session, object->pa_pattern));
        const bool had_objects = !m_model.objects.empty();
        // Jobs that only read cannot move anything, and an opened project is seated by its own rule.
        static const std::set<std::string> unseating{"init", "openProject", "saveProject", "exportModel", "evaluateRules",
            "parsePreset", "resolvePreset", "normalizeOptions", "measureFeatures", "checkMeshHealth"};
        const bool seats = op.rfind("get", 0) != 0 && op.rfind("list", 0) != 0 && !unseating.count(op);
        const auto heights = seats ? OrcaEngine::instanceHeights(m_model) : OrcaEngine::InstanceHeights{};

        json result_data;
        if (op == "init") {
            result_data = op_init(args);
        } else if (op == "loadVendors") {
            result_data = op_loadVendors(args);
        } else if (op == "listPresets") {
            result_data = op_listPresets(args);
        } else if (op == "getCompatiblePresets") {
            result_data = op_getCompatiblePresets(args);
        } else if (op == "selectPresets") {
            result_data = op_selectPresets(args);
        } else if (op == "removeFilamentSlot") {
            result_data = op_removeFilamentSlot(args);
        } else if (op == "getWipeTowerPreview") {
            result_data = op_getWipeTowerPreview(args);
        } else if (op == "getConfig") {
            result_data = op_getConfig(args);
        } else if (op == "mergeFilamentPresets") {
            result_data = op_mergeFilamentPresets(args);
        } else if (op == "getPresetConfig") {
            result_data = op_getPresetConfig(args);
        } else if (op == "getConfigDef") {
            result_data = op_getConfigDef(args);
        } else if (op == "evaluateRules") {
            result_data = op_evaluateRules(args);
        } else if (op == "setOptions") {
            result_data = op_setOptions(args);
        } else if (op == "normalizeOptions") {
            result_data = op_normalizeOptions(args);
        } else if (op == "resolvePreset") {
            result_data = op_resolvePreset(args);
        } else if (op == "setOption") {
            result_data = op_setOption(args);
        } else if (op == "getOption") {
            result_data = op_getOption(args);
        } else if (op == "resetOptions") {
            result_data = op_resetOptions(args);
        } else if (op == "loadModel") {
            result_data = op_loadModel(args);
        } else if (op == "addModel") {
            result_data = op_addModel(args);
        } else if (op == "loadStepMesh") {
            result_data = op_loadStepMesh(args);
        } else if (op == "listObjects") {
            result_data = op_listObjects(args);
        } else if (op == "getMesh") {
            result_data = op_getMesh(args);
        } else if (op == "getVolume") {
            result_data = OrcaWasm::getVolume(m_model, args);
        } else if (op == "setVolumeTransform") {
            result_data = OrcaWasm::setVolumeTransform(m_model, args);
        } else if (op == "setInstanceTransform") {
            result_data = op_setInstanceTransform(args);
        } else if (op == "deleteInstances") {
            result_data = OrcaWasm::deleteInstances(m_model, args);
            if (m_model.objects.empty())
                reset_retained_print();
        } else if (op == "deleteObject") {
            result_data = op_deleteObject(args);
        } else if (op == "moveObject") {
            result_data = op_moveObject(args);
        } else if (op == "duplicateInstance") {
            result_data = op_duplicateInstance(args);
        } else if (op == "mirrorInstance") {
            result_data = op_mirrorInstance(args);
        } else if (op == "copySelection") {
            result_data = op_copySelection(args);
        } else if (op == "pasteSelection") {
            result_data = op_pasteSelection(args);
        } else if (op == "cloneObject") {
            result_data = op_cloneObject(args);
        } else if (op == "exportModel") {
            result_data = op_exportModel(args);
        } else if (op == "placeObjects") {
            result_data = op_placeObjects(args);
        } else if (op == "arrange") {
            result_data = op_arrange(args);
        } else if (op == "openProject") {
            result_data = op_openProject(args);
        } else if (op == "saveProject") {
            result_data = op_saveProject(args);
        } else if (op == "getObjectTree") {
            result_data = op_getObjectTree(args);
        } else if (op == "addVolume") {
            result_data = op_addVolume(args);
        } else if (op == "moveVolume") {
            result_data = op_moveVolume(args);
        } else if (op == "deleteVolume") {
            result_data = op_deleteVolume(args);
        } else if (op == "renameObject") {
            result_data = op_renameObject(args);
        } else if (op == "renameVolume") {
            result_data = op_renameVolume(args);
        } else if (op == "setObjectConfig") {
            result_data = op_setObjectConfig(args);
        } else if (op == "resetObjectConfig") {
            result_data = op_resetObjectConfig(args);
        } else if (op == "setLayerRanges") {
            result_data = op_setLayerRanges(args);
        } else if (op == "setVolumeExtruder") {
            result_data = op_setVolumeExtruder(args);
        } else if (op == "mergeObjects") {
            result_data = op_mergeObjects(args);
        } else if (op == "setVolumeType") {
            result_data = op_setVolumeType(args);
        } else if (op == "getMeasurementFeature") {
            result_data = OrcaWasm::getMeasurementFeature(m_model, args);
        } else if (op == "measureFeatures") {
            result_data = OrcaWasm::measureFeatures(args);
        } else if (op == "listPlates") {
            result_data = op_listPlates(args);
        } else if (op == "duplicatePlate") {
            result_data = op_duplicatePlate(args);
        } else if (op == "addPlate") {
            result_data = op_addPlate(args);
        } else if (op == "deletePlate") {
            result_data = op_deletePlate(args);
        } else if (op == "setPlateConfig") {
            result_data = op_setPlateConfig(args);
        } else if (op == "getSupportPainting") {
            result_data = op_getSupportPainting(args);
        } else if (op == "setSupportPainting") {
            result_data = op_setSupportPainting(args);
        } else if (op == "clearSupportPainting") {
            result_data = op_clearSupportPainting(args);
        } else if (op == "getSeamPainting") {
            result_data = op_getSeamPainting(args);
        } else if (op == "setSeamPainting") {
            result_data = op_setSeamPainting(args);
        } else if (op == "clearSeamPainting") {
            result_data = op_clearSeamPainting(args);
        } else if (op == "parsePreset") {
            result_data = op_parsePreset(args);
        } else if (op == "setupCalibration") {
            result_data = op_setupCalibration(args);
        } else if (op == "getCalibration") {
            result_data = op_getCalibration(args);
        } else if (op == "setCalibration") {
            result_data = op_setCalibration(args);
        } else if (op == "cutObject") {
            result_data = op_cutObject(args);
        } else if (op == "cutObjectWithConnectors") {
            result_data = op_cutObjectWithConnectors(args);
        } else if (op == "getMeshHealth") {
            result_data = op_getMeshHealth(args);
        } else if (op == "checkMeshHealth") {
            result_data = op_checkMeshHealth(args);
        } else if (op == "repairObject") {
            result_data = op_repairObject(args);
        } else if (op == "repairMesh") {
            result_data = op_repairMesh(args);
        } else if (op == "paintStroke") {
            result_data = op_paintStroke(args);
        } else if (op == "getPaintOverlay") {
            result_data = op_getPaintOverlay(args);
        } else if (op == "getPaintData") {
            result_data = op_getPaintData(args);
        } else if (op == "setPaintData") {
            result_data = op_setPaintData(args);
        } else if (op == "clearPaint") {
            result_data = op_clearPaint(args);
        } else if (op == "getLayerHeightProfile") {
            result_data = op_getLayerHeightProfile(args);
        } else if (op == "setLayerHeightProfile") {
            result_data = op_setLayerHeightProfile(args);
        } else if (op == "adaptiveLayerHeights") {
            result_data = op_adaptiveLayerHeights(args);
        } else if (op == "smoothLayerHeights") {
            result_data = op_smoothLayerHeights(args);
        } else if (op == "adjustLayerHeights") {
            result_data = op_adjustLayerHeights(args);
        } else if (op == "resetLayerHeights") {
            result_data = op_resetLayerHeights(args);
        } else if (op == "getObjectLayers") {
            result_data = op_getObjectLayers(args);

        } else if (op == "autoOrient") { result_data = op_autoOrient(args);
        } else if (op == "getPlanarFacets") { result_data = op_getPlanarFacets(args);
        } else if (op == "placeOnFace") { result_data = op_placeOnFace(args);
        } else if (op == "splitObject") { result_data = op_splitObject(args);
        } else if (op == "splitVolume") { result_data = op_splitVolume(args);
        } else if (op == "textureDisplace") {
            result_data = OrcaWasm::textureDisplace(m_model, args);
            reset_retained_print();
        } else if (op == "simplifyVolume") { result_data = op_simplifyVolume(args);
        } else if (op == "meshBoolean") { result_data = op_meshBoolean(args);
        } else if (op == "addSvg") { result_data = op_addSvg(args);
        } else if (op == "updateSvg") {
            result_data = op_updateSvg(args);
            reset_retained_print();
        } else if (op == "getSvg") { result_data = op_getSvg(args);
        } else if (op == "getBrimEars") { result_data = op_getBrimEars(args);
        } else if (op == "setBrimEars") { result_data = op_setBrimEars(args);
        } else if (op == "clearBrimEars") { result_data = op_clearBrimEars(args);
} else if (op == "addText") {
            result_data = op_addText(args);
        } else if (op == "updateText") {
            result_data = op_updateText(args);
            reset_retained_print();
        } else if (op == "getText") {
            result_data = op_getText(args);
        } else if (op == "getLayerEvents") {
            result_data = op_getLayerEvents(args);
        } else if (op == "setLayerEvents") {
            result_data = op_setLayerEvents(args);
        } else if (op == "clearLayerEvents") {
            result_data = op_clearLayerEvents(args);
        } else {
            throw Slic3r::RuntimeError("Unknown operation: " + op);
        }
        // Desktop's delete all (Plater.cpp) drops the layer events with the objects.
        if (had_objects && m_model.objects.empty() && (op == "deleteObject" || op == "deleteInstances" || op == "deletePlate")) {
            m_model.plates_custom_gcodes.clear();
            m_model.calib_pa_pattern.reset();
        }
        // Here rather than at slice time, so plate membership never sees an object under the bed.
        if (seats)
            OrcaEngine::seatEdited(m_model, heights);
        if (!marks_before.empty())
            follow_calibration(marks_before);
        // Last, when the handles are where they stay. Opening did this already, with its warning.
        if (seats)
            place_pattern_blocks();
        return json{{"ok", true}, {"result", result_data}}.dump();
    } catch (const std::exception& e) {
        return json{{"ok", false}, {"error", e.what()}}.dump();
    } catch (...) {
        return json{{"ok", false}, {"error", "Unknown exception"}}.dump();
    }
}

json Engine::Impl::op_init(const json& args) {
    if (args.contains("resourcesDir") && args["resourcesDir"].is_string()) {
        m_resources_dir = args["resourcesDir"].get<std::string>();
    }
    if (args.contains("dataDir") && args["dataDir"].is_string()) {
        m_data_dir = args["dataDir"].get<std::string>();
    }

    Slic3r::set_resources_dir(m_resources_dir);
    Slic3r::set_data_dir(m_data_dir);
    Slic3r::set_var_dir((std::filesystem::path(m_resources_dir) / "images").string());
    Slic3r::set_sys_shapes_dir((std::filesystem::path(m_resources_dir) / "shapes").string());
    Slic3r::set_custom_gcodes_dir((std::filesystem::path(m_resources_dir) / "custom_gcodes").string());

    boost::log::core::get()->set_filter(boost::log::trivial::severity >= boost::log::trivial::warning);

    return json::object();
}

namespace {

// Loading a brand builds the bundle anew. What the open project put into the old one moves over:
// the presets it brought, the selection with its unsaved values, the filament slots and the
// settings. False when the new bundle lacks one of the selected presets.
bool keep_project(const Slic3r::PresetBundle& from, Slic3r::PresetBundle& to) {
    const auto keep = [](const Slic3r::PresetCollection& from, Slic3r::PresetCollection& to) {
        for (const auto& preset : from)
            if (preset.is_external || preset.is_project_embedded)
                to.load_preset(preset.file, preset.name, Slic3r::DynamicPrintConfig(preset.config), false) = preset;
        const std::string selected = from.get_selected_preset_name();
        if (!to.find_preset(selected))
            return false;
        to.select_preset_by_name(selected, true);
        // What the bundle says about the preset stays the new one's: its vendor, and the printers for
        // which a brand's preset replaces this one.
        const Slic3r::VendorProfile* vendor = to.get_edited_preset().vendor;
        const std::set<std::string> excluded_from = to.get_edited_preset().m_excluded_from;
        to.get_edited_preset() = from.get_edited_preset();
        to.get_edited_preset().vendor = vendor;
        to.get_edited_preset().m_excluded_from = excluded_from;
        return true;
    };
    // All three run, so that the project's presets move over whatever is selected.
    const bool prints = keep(from.prints, to.prints);
    const bool filaments = keep(from.filaments, to.filaments);
    const bool printers = keep(from.printers, to.printers);
    if (!prints || !filaments || !printers ||
        std::any_of(from.filament_presets.begin(), from.filament_presets.end(),
                    [&to](const std::string& name) { return !to.filaments.find_preset(name); }))
        return false;
    to.filament_presets = from.filament_presets;
    to.project_config = from.project_config;
    return true;
}

} // namespace

json Engine::Impl::op_loadVendors(const json& args) {
    std::string prev_printer = m_selected_printer;
    std::string prev_process = m_selected_process;
    std::vector<std::string> prev_filaments = m_selected_filaments;
    const std::unique_ptr<Slic3r::PresetBundle> previous = std::move(m_bundle);

    m_bundle = std::make_unique<Slic3r::PresetBundle>();
    Slic3r::AppConfig app_config;
    m_bundle->load_presets(app_config, Slic3r::ForwardCompatibilitySubstitutionRule::EnableSilent,
                           Slic3r::PresetBundle::PresetPreferences(), nullptr, true);
    m_bundle->normalize_compatible_presets();
    m_bundle->update_multi_material_filament_presets();
    m_bundle->update_compatible(Slic3r::PresetSelectCompatibleType::Never);
    m_bundle->project_config.set_key_value("curr_bed_type", new Slic3r::ConfigOptionEnum<Slic3r::BedType>(Slic3r::btPC));

    for (auto& p : m_bundle->printers) p.is_visible = true;
    for (auto& p : m_bundle->prints) p.is_visible = true;
    for (auto& p : m_bundle->filaments) p.is_visible = true;

    if (previous && !prev_printer.empty() && keep_project(*previous, *m_bundle)) {
        m_bundle->update_compatible(Slic3r::PresetSelectCompatibleType::Never);
    } else {
        if (!prev_printer.empty() && m_bundle->printers.find_preset(prev_printer) != nullptr) {
            m_bundle->printers.select_preset_by_name(prev_printer, true);
            m_selected_printer = prev_printer;
        } else {
            m_selected_printer.clear();
        }

        if (!prev_process.empty() && m_bundle->prints.find_preset(prev_process) != nullptr) {
            m_bundle->prints.select_preset_by_name(prev_process, true);
            m_selected_process = prev_process;
        } else {
            m_selected_process.clear();
        }

        bool all_filaments_exist = !prev_filaments.empty();
        for (const auto& f : prev_filaments) {
            if (m_bundle->filaments.find_preset(f) == nullptr) {
                all_filaments_exist = false;
                break;
            }
        }
        if (all_filaments_exist) {
            m_bundle->set_num_filaments(static_cast<unsigned int>(prev_filaments.size()));
            m_bundle->filament_presets = prev_filaments;
            m_bundle->filaments.select_preset_by_name(prev_filaments[0], true);
            for (size_t i = 0; i < prev_filaments.size(); ++i) {
                if (const auto* p = m_bundle->filaments.find_preset(prev_filaments[i], false)) {
                    if (p->config.has("filament_colour") && !p->config.opt_string("filament_colour").empty()) {
                        m_bundle->project_config.option<Slic3r::ConfigOptionStrings>("filament_colour")->values[i] = p->config.opt_string("filament_colour");
                        m_bundle->project_config.option<Slic3r::ConfigOptionStrings>("filament_multi_colour")->values[i] = p->config.opt_string("filament_colour");
                    }
                }
            }
            m_selected_filaments = prev_filaments;
        } else {
            m_selected_filaments.clear();
        }

        if (!m_selected_printer.empty()) {
            if (m_bundle->printers.get_edited_preset().printer_technology() == Slic3r::ptFFF)
                m_bundle->project_config.set_key_value("curr_bed_type", new Slic3r::ConfigOptionEnum<Slic3r::BedType>(m_bundle->printers.get_edited_preset().get_default_bed_type(m_bundle.get())));
            m_bundle->update_multi_material_filament_presets();
            m_bundle->update_compatible(Slic3r::PresetSelectCompatibleType::Never);
        }
    }

    json vendors_arr = json::array();
    for (const auto& [vname, vprofile] : m_bundle->vendors) {
        size_t printers_cnt = 0;
        for (const auto& p : m_bundle->printers) {
            auto vp = m_bundle->printers.get_preset_with_vendor_profile(p);
            if (vp.vendor && (vp.vendor->name == vname || vp.vendor->id == vname))
                printers_cnt++;
        }
        size_t processes_cnt = 0;
        for (const auto& p : m_bundle->prints) {
            auto vp = m_bundle->prints.get_preset_with_vendor_profile(p);
            if (vp.vendor && (vp.vendor->name == vname || vp.vendor->id == vname))
                processes_cnt++;
        }
        size_t filaments_cnt = 0;
        for (const auto& p : m_bundle->filaments) {
            auto vp = m_bundle->filaments.get_preset_with_vendor_profile(p);
            if (vp.vendor && (vp.vendor->name == vname || vp.vendor->id == vname))
                filaments_cnt++;
        }
        vendors_arr.push_back({
            {"name", vname},
            {"printers", printers_cnt},
            {"processes", processes_cnt},
            {"filaments", filaments_cnt}
        });
    }

    return json{{"vendors", vendors_arr}};
}

json Engine::Impl::op_listPresets(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized; call loadVendors first");
    std::string kind = args.at("kind").get<std::string>();
    bool compatibleOnly = args.value("compatibleOnly", false);

    Slic3r::PresetCollection* collection = nullptr;
    if (kind == "printer") collection = &m_bundle->printers;
    else if (kind == "process") collection = &m_bundle->prints;
    else if (kind == "filament") collection = &m_bundle->filaments;
    else throw Slic3r::RuntimeError("Unknown preset kind: " + kind);

    json list = json::array();
    for (const auto& p : *collection) {
        if (compatibleOnly && !p.is_compatible) continue;
        auto vp = collection->get_preset_with_vendor_profile(p);
        std::string vname = (vp.vendor ? (vp.vendor->name.empty() ? vp.vendor->id : vp.vendor->name) : "");
        list.push_back({
            {"name", p.name},
            {"vendor", vname},
            {"bundle", vp.vendor ? vp.vendor->id : ""},
            {"isSystem", p.is_system},
            {"isCompatible", p.is_compatible},
            {"inherits", p.inherits()}
        });
    }
    return list;
}

namespace {

void apply_json_values_to_config(Slic3r::DynamicPrintConfig& config, const json& values) {
    if (!values.is_object()) return;
    json errors = json::array();
    const auto normalized = normalize_options(values, errors);
    if (has_fatal_errors(errors)) throw Slic3r::RuntimeError("Invalid preset overrides: " + errors.dump());
    config.apply(normalized);
}

} // namespace

json Engine::Impl::op_getCompatiblePresets(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized; call loadVendors first");

    std::string printer = args.at("printer").get<std::string>();
    std::string printer_name = args.value("printerName", printer);

    if (m_bundle->printers.find_preset(printer) == nullptr)
        throw Slic3r::RuntimeError("Unknown printer preset: " + printer);

    const std::string process = args.value("process", "");
    const std::string process_name = args.value("processName", process);

    if (!process.empty() && m_bundle->prints.find_preset(process) == nullptr)
        throw Slic3r::RuntimeError("Unknown process preset: " + process);

    // Make an isolated copy of m_bundle so current selection and compatibility state remain unchanged.
    Slic3r::PresetBundle temp_bundle(*m_bundle);
    if (!temp_bundle.printers.select_preset_by_name(printer, true))
        throw Slic3r::RuntimeError("Failed to select printer: " + printer);

    Slic3r::Preset& active_printer = temp_bundle.printers.get_edited_preset();
    if (printer_name != printer) {
        active_printer.name = printer_name;
        active_printer.inherits() = printer;
        active_printer.is_system = false;
        active_printer.is_default = false;
    }

    if (args.contains("printerOverrides") && args["printerOverrides"].is_object()) {
        apply_json_values_to_config(active_printer.config, args["printerOverrides"]);
    }

    if (!process.empty()) {
        if (!temp_bundle.prints.select_preset_by_name(process, true))
            throw Slic3r::RuntimeError("Failed to select process: " + process);

        Slic3r::Preset& active_process = temp_bundle.prints.get_edited_preset();
        if (process_name != process) {
            active_process.name = process_name;
            active_process.inherits() = process;
            active_process.is_system = false;
            active_process.is_default = false;
        }

        if (args.contains("processOverrides") && args["processOverrides"].is_object()) {
            apply_json_values_to_config(active_process.config, args["processOverrides"]);
        }
    }

    // A given process stays selected; without one the engine picks a process that fits the printer.
    temp_bundle.update_compatible(process.empty() ? Slic3r::PresetSelectCompatibleType::Always
                                                  : Slic3r::PresetSelectCompatibleType::Never);

    json comp_processes = json::array();
    for (const auto& p : temp_bundle.prints) {
        if (p.is_compatible) comp_processes.push_back(p.name);
    }

    json comp_filaments = json::array();
    for (const auto& f : temp_bundle.filaments) {
        if (f.is_compatible) comp_filaments.push_back(f.name);
    }

    const Slic3r::PresetWithVendorProfile active_printer_with_vendor =
        temp_bundle.printers.get_preset_with_vendor_profile(active_printer);

    Slic3r::DynamicPrintConfig extra_config;
    extra_config.set_key_value("printer_preset", new Slic3r::ConfigOptionString(active_printer.name));
    const Slic3r::ConfigOption* opt = active_printer.config.option("nozzle_diameter");
    if (opt) {
        extra_config.set_key_value("num_extruders",
            new Slic3r::ConfigOptionInt(static_cast<int>(static_cast<const Slic3r::ConfigOptionFloats*>(opt)->values.size())));
    }

    json comp_user_presets = json::array();
    if (args.contains("userPresets") && args["userPresets"].is_array()) {
        for (const auto& up : args["userPresets"]) {
            std::string uname = up.value("name", "");
            std::string ukind = up.value("kind", "");
            std::string uinherits = up.value("inherits", "");
            if (uname.empty() || ukind.empty()) continue;

            const Slic3r::Preset* parent = nullptr;
            Slic3r::PresetCollection* collection = nullptr;
            if (ukind == "process") {
                collection = &temp_bundle.prints;
            } else if (ukind == "filament") {
                collection = &temp_bundle.filaments;
            }
            if (!collection) continue;

            if (!uinherits.empty()) {
                parent = collection->find_preset2(uinherits, true);
            }

            bool has_custom_compat = false;
            if (up.contains("values") && up["values"].is_object()) {
                const auto& vals = up["values"];
                if (vals.contains("compatible_printers") || vals.contains("compatible_printers_condition")) {
                    has_custom_compat = true;
                }
                // A preset whose parent is missing is left out below, whatever processes it names.
                if ((parent || uinherits.empty()) &&
                    (vals.contains("compatible_prints") || vals.contains("compatible_prints_condition"))) {
                    has_custom_compat = true;
                }
            }

            if (!has_custom_compat) {
                // Desktop does not load a user preset whose parent is missing, so it is never exported.
                if (parent ? parent->is_compatible : uinherits.empty())
                    comp_user_presets.push_back(uname);
            } else {
                Slic3r::Preset custom_preset(ukind == "process" ? Slic3r::Preset::TYPE_PRINT : Slic3r::Preset::TYPE_FILAMENT, uname);
                if (parent) {
                    custom_preset = *parent;
                }
                custom_preset.name = uname;
                custom_preset.is_system = false;
                custom_preset.is_default = false;
                if (!uinherits.empty()) {
                    custom_preset.inherits() = uinherits;
                }

                if (up.contains("values") && up["values"].is_object()) {
                    apply_json_values_to_config(custom_preset.config, up["values"]);
                }

                const Slic3r::PresetWithVendorProfile custom_with_vendor(custom_preset, parent ? parent->vendor : nullptr);
                bool compat = Slic3r::is_compatible_with_printer(custom_with_vendor, active_printer_with_vendor, &extra_config);
                if (compat && ukind == "filament" && temp_bundle.prints.get_selected_idx() != size_t(-1)) {
                    const Slic3r::PresetWithVendorProfile print_with_vendor = temp_bundle.prints.get_edited_preset_with_vendor_profile();
                    compat = Slic3r::is_compatible_with_print(custom_with_vendor, print_with_vendor, active_printer_with_vendor);
                }
                if (compat) {
                    comp_user_presets.push_back(uname);
                }
            }
        }
    }

    return json{
        {"compatibleUserPresets", comp_user_presets},
        {"compatibleProcesses", comp_processes},
        {"compatibleFilaments", comp_filaments}
    };
}

json Engine::Impl::op_selectPresets(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized; call loadVendors first");
    std::string printer_name = args.at("printer").get<std::string>();
    std::string process_name = args.at("process").get<std::string>();
    std::vector<std::string> filament_names = args.at("filaments").get<std::vector<std::string>>();

    if (m_bundle->printers.find_preset(printer_name) == nullptr)
        throw Slic3r::RuntimeError("Unknown printer preset: " + printer_name);
    if (m_bundle->prints.find_preset(process_name) == nullptr)
        throw Slic3r::RuntimeError("Unknown process preset: " + process_name);
    if (filament_names.empty())
        throw Slic3r::RuntimeError("No filaments specified");
    for (auto& f : filament_names) {
        const auto* preset = m_bundle->filaments.find_preset(f);
        if (preset == nullptr)
            throw Slic3r::RuntimeError("Unknown filament preset: " + f);
        f = preset->name;
    }

    m_options_override.clear();

    if (auto* pr = m_bundle->printers.find_preset(printer_name)) pr->is_visible = true;
    if (auto* proc = m_bundle->prints.find_preset(process_name)) proc->is_visible = true;
    for (const auto& f : filament_names) {
        if (auto* fil = m_bundle->filaments.find_preset(f)) fil->is_visible = true;
    }
    m_bundle->printers.select_preset_by_name(printer_name, true);
    m_selected_printer = m_bundle->printers.get_edited_preset().name;

    if (m_bundle->printers.get_edited_preset().printer_technology() == Slic3r::ptFFF)
        m_bundle->project_config.set_key_value("curr_bed_type", new Slic3r::ConfigOptionEnum<Slic3r::BedType>(m_bundle->printers.get_edited_preset().get_default_bed_type(m_bundle.get())));

    m_bundle->prints.select_preset_by_name(process_name, true);
    m_selected_process = m_bundle->prints.get_edited_preset().name;

    m_bundle->filament_presets = std::move(filament_names);
    // Tool changers require one slot per tool. Size project vectors to the
    // actual selection before setting colors or reporting the active slots.
    m_bundle->update_filament_count();
    m_bundle->set_num_filaments(static_cast<unsigned int>(m_bundle->filament_presets.size()));
    m_bundle->filaments.select_preset_by_name(m_bundle->filament_presets.front(), true);
    for (size_t i = 0; i < m_bundle->filament_presets.size(); ++i) {
        if (const auto* p = m_bundle->filaments.find_preset(m_bundle->filament_presets[i], false)) {
            if (p->config.has("filament_colour") && !p->config.opt_string("filament_colour").empty()) {
                m_bundle->project_config.option<Slic3r::ConfigOptionStrings>("filament_colour")->values[i] = p->config.opt_string("filament_colour");
                m_bundle->project_config.option<Slic3r::ConfigOptionStrings>("filament_multi_colour")->values[i] = p->config.opt_string("filament_colour");
            }
        }
    }

    m_bundle->update_multi_material_filament_presets();
    m_bundle->update_compatible(Slic3r::PresetSelectCompatibleType::Never);

    m_selected_filaments = m_bundle->filament_presets;

    return json{
        {"printer", m_selected_printer},
        {"process", m_selected_process},
        {"filaments", m_selected_filaments}
    };
}

json Engine::Impl::op_removeFilamentSlot(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
    const size_t count = m_selected_filaments.size();
    if (!args.at("filamentIndex").is_number_integer() || args.at("filamentIndex").get<int64_t>() < 0)
        throw Slic3r::RuntimeError("Invalid filament index");
    const size_t slot = args.at("filamentIndex").get<size_t>();
    if (slot >= count || count <= 1 ||
        count > size_t(Slic3r::EnforcerBlockerType::ExtruderMax))
        throw Slic3r::RuntimeError("Cannot remove this filament slot");
    const auto& selection = args.at("selection");
    if (selection.at("filaments").size() != count - 1)
        throw Slic3r::RuntimeError("Invalid remaining filament count");
    const auto projected = op_resetOptions({{"filamentIndex", slot}, {"removeFilamentSlot", true},
                                           {"overrides", args.at("overrides")}}).at("filamentOverrides");

    // Stage geometry, painting and plate settings before touching live state.
    Slic3r::Model candidate(m_model);
    std::map<int, int> relocations;
    for (size_t i = slot; i < count; ++i) relocations.emplace(int(i), i == slot ? 0 : int(i - 1));
    Slic3r::remap_model_filament_slots(candidate, relocations);
    for (auto* object : candidate.objects) {
        remap_slot_selectors(object->config, slot);
        for (auto* volume : object->volumes) remap_slot_selectors(volume->config, slot);
        for (auto& range : object->layer_config_ranges) {
            remap_slot_selectors(range.second, slot);
            // remap_model_filament_slots() leaves the ranges out.
            if (range.second.has("extruder"))
                range.second.set("extruder", remap_slot_selector(range.second.extruder(), slot));
        }
    }
    std::vector<std::unique_ptr<Slic3r::PlateData>> plates;
    Slic3r::PlateDataPtrs next_plates;
    next_plates.reserve(m_plate_data.size());
    for (const auto* plate : m_plate_data) {
        plates.emplace_back(std::make_unique<Slic3r::PlateData>(*plate));
        auto& next = *plates.back();
        // Imported plate maps retain their original width when slots are added.
        // Match full_config's defaults for newly introduced slots before erasing.
        for (const auto& key : next.config.keys()) {
            if (!is_slot_map(key)) continue;
            if (auto* map = dynamic_cast<Slic3r::ConfigOptionInts*>(next.config.option(key)))
                map->values.resize(count, key == "filament_map" ? 1 : 0);
        }
        next.config = project_removed_slot(next.config, count, slot, false);
        if (!next.filament_maps.empty()) {
            next.filament_maps.resize(count, 1);
            next.filament_maps.erase(next.filament_maps.begin() + slot);
        }
        next.is_sliced_valid = false;
        next_plates.push_back(&next);
    }
    auto staged_bundle = std::make_unique<Slic3r::PresetBundle>(*m_bundle);
    auto previous_options = m_options_override;
    auto previous_printer = m_selected_printer;
    auto previous_process = m_selected_process;
    auto previous_filaments = m_selected_filaments;
    auto previous_bundle = std::move(m_bundle);
    m_bundle = std::move(staged_bundle);
    try {
        // Feed effective project maps into desktop's existing slot deletion,
        // including its flush/mixed metadata handling, before selecting presets.
        json errors = json::array();
        const auto original = normalize_options(args.at("overrides"), errors);
        for (const auto& key : original.keys())
            if (is_slot_map(key)) m_bundle->project_config.set_key_value(key, original.option(key)->clone());
        m_bundle->update_num_filaments(unsigned(slot));
        remap_slot_selectors(m_bundle->project_config, slot);
        json result = op_selectPresets(selection);
        if (m_selected_filaments.size() != count - 1) throw Slic3r::RuntimeError("Native filament count changed");
        json options = op_mergeFilamentPresets({{"slots", args.at("slots")}});
        for (const auto& [key, value] : args.at("baselineOverrides").items()) options[key] = value;
        const auto baseline_applied = op_setOptions({{"options", options}});
        if (has_fatal_errors(baseline_applied.at("errors"))) throw Slic3r::RuntimeError(baseline_applied.dump());
        result["baseline"] = op_getConfig(json::object());
        for (const auto& [key, value] : projected.items()) options[key] = value;
        const auto applied = op_setOptions({{"options", options}});
        if (has_fatal_errors(applied.at("errors"))) throw Slic3r::RuntimeError(applied.dump());
        result["overrides"] = projected;
        result["config"] = op_getConfig(json::object());
        result["rules"] = op_evaluateRules({{"kind", "print"}, {"filamentIndex", args.value("activeFilamentIndex", 0)}});
        // All validation, allocation, remapping and serialization succeeded.
        m_model = std::move(candidate);
        m_plate_data.swap(next_plates);
        for (auto& plate : plates) plate.release();
        for (auto* plate : next_plates) delete plate;
        return result;
    } catch (...) {
        m_bundle = std::move(previous_bundle);
        m_options_override = std::move(previous_options);
        m_selected_printer = std::move(previous_printer);
        m_selected_process = std::move(previous_process);
        m_selected_filaments = std::move(previous_filaments);
        throw;
    }
}

json Engine::Impl::op_getWipeTowerPreview(const json& args) {
    if (!m_bundle) return {{"enabled", false}};
    auto config = m_bundle->full_config();
    config.apply(m_options_override);
    const size_t plate = static_cast<size_t>(std::max(0, args.value("plateIndex", 0)));
    if (plate < m_plate_data.size()) config.apply(m_plate_data[plate]->config);
    if (!config.opt_bool("enable_prime_tower")) return {{"enabled", false}};
    OrcaEngine::listPlates(m_model, m_plate_data, config);
    if (plate >= m_plate_data.size()) return {{"enabled", false}};
    const PrintableFlags restore_printable(m_model);
    keep_instances_on_plate(m_model, config, int(plate), m_plate_data.size(), [] {}); // as the slice does
    const auto footprint = OrcaEngine::plateTowerFootprint(config, m_model, m_plate_data, plate);
    if (!footprint) return {{"enabled", false}};
    const Slic3r::Vec2d position = OrcaEngine::wipeTowerPosition(config, m_model, m_plate_data, plate, footprint);
    return {{"enabled", true}, {"width", footprint->width}, {"depth", footprint->depth}, {"height", footprint->height},
            {"brim", footprint->brim_width}, {"x", position.x()}, {"y", position.y()},
            {"rotation", config.opt_float("wipe_tower_rotation_angle")}};
}

json Engine::Impl::op_getConfig(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized; call loadVendors first");
    Slic3r::DynamicPrintConfig config = m_bundle->full_config();
    config.apply(m_options_override);
    OrcaWeb::add_missing_extruder_reset(config);

    json res = json::object();
    const auto& filament_keys = Slic3r::Preset::filament_options();
    const bool project_slot = args.contains("filamentIndex") && !args.at("filamentIndex").is_null();
    if (project_slot) {
        if (!args.at("filamentIndex").is_number_integer() || args.at("filamentIndex").get<int64_t>() < 0) {
            throw Slic3r::RuntimeError("Invalid filament index");
        }
    }
    const size_t slot = project_slot ? args.at("filamentIndex").get<size_t>() : 0;
    const auto* colours = config.option<Slic3r::ConfigOptionStrings>("filament_colour");
    const size_t count = colours ? colours->values.size() : m_selected_filaments.size();
    if (project_slot && slot >= count) throw Slic3r::RuntimeError("Invalid filament index");
    for (const std::string& key : config.keys()) {
        if (!project_slot) {
            res[key] = config.opt_serialize(key);
            continue;
        }
        if (key != "filament_colour" && std::find(filament_keys.begin(), filament_keys.end(), key) == filament_keys.end()) continue;
        if (args.contains("keys") && std::find(args.at("keys").begin(), args.at("keys").end(), key) == args.at("keys").end()) continue;
        const auto* source = config.option(key);
        std::unique_ptr<Slic3r::ConfigOption> value(source->clone());
        if (const auto* vector = dynamic_cast<const Slic3r::ConfigOptionVectorBase*>(source)) {
            // Keep each filament's complete nozzle-variant stride and native string escaping.
            const size_t stride = vector->size() >= count && vector->size() % count == 0 ? vector->size() / count : vector->size();
            const size_t start = vector->size() >= count && vector->size() % count == 0 ? slot * stride : 0;
            static_cast<Slic3r::ConfigOptionVectorBase*>(value.get())->set(source, start, stride);
        }
        res[key] = value->serialize();
    }
    return res;
}

// The options of one preset as stored, without selecting it, so presets can be compared with the active one.
json Engine::Impl::op_getPresetConfig(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized; call loadVendors first");
    const std::string kind = args.at("kind").get<std::string>();
    const std::string name = args.at("name").get<std::string>();

    Slic3r::PresetCollection* collection = nullptr;
    if (kind == "printer") collection = &m_bundle->printers;
    else if (kind == "process") collection = &m_bundle->prints;
    else if (kind == "filament") collection = &m_bundle->filaments;
    else throw Slic3r::RuntimeError("Unknown preset kind: " + kind);

    const Slic3r::Preset* preset = collection->find_preset(name, false);
    if (!preset) throw Slic3r::RuntimeError("Unknown " + kind + " preset: " + name);

    json res = json::object();
    for (const std::string& key : preset->config.keys()) res[key] = preset->config.opt_serialize(key);
    return res;
}

// Use desktop's multi-filament merge, including per-extruder vector strides.
json Engine::Impl::op_mergeFilamentPresets(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
    const auto& slots = args.at("slots");
    if (!slots.is_array() || slots.empty() || slots.size() > 16)
        throw Slic3r::RuntimeError("Expected 1 to 16 filament slots");
    std::vector<Slic3r::Preset> presets;
    std::set<std::string> changed_keys;
    const auto& allowed = Slic3r::Preset::filament_options();
    for (const auto& slot : slots) {
        const auto name = slot.at("preset").get<std::string>();
        const auto* base = m_bundle->filaments.find_preset(name, false);
        if (!base) throw Slic3r::RuntimeError("Unknown filament preset: " + name);
        presets.push_back(*base);
        if (!slot.contains("values")) continue;
        if (!slot["values"].is_object()) throw Slic3r::RuntimeError("Filament overrides must be an object");
        for (const auto& [key, value] : slot["values"].items()) {
            const auto* definition = Slic3r::print_config_def.get(key);
            if (!definition) continue;
            if (key != "filament_colour" && std::find(allowed.begin(), allowed.end(), key) == allowed.end())
                throw Slic3r::RuntimeError("Not a filament option: " + key);
            std::unique_ptr<Slic3r::ConfigOption> option(definition->create_empty_option());
            if (!valid_numeric_option(*option, value.get<std::string>()))
                throw Slic3r::RuntimeError("Invalid filament option value: " + key);
            presets.back().config.set_deserialize_strict(key, value.get<std::string>());
            changed_keys.insert(key);
        }
    }
    // Colours belong to the project, but user filament presets may supply a colour.
    // Include it in every slot so the desktop vector merge can collect it safely.
    if (changed_keys.count("filament_colour")) {
        const auto* colours = m_bundle->project_config.option<Slic3r::ConfigOptionStrings>("filament_colour");
        for (size_t i = 0; i < presets.size(); ++i) {
            if (!presets[i].config.has("filament_colour")) {
                const std::string colour = colours && !colours->values.empty()
                    ? colours->values[std::min(i, colours->values.size() - 1)] : "#FFFFFF";
                presets[i].config.set_deserialize_strict("filament_colour", colour);
            }
        }
    }
    auto printer = m_bundle->printers.get_edited_preset();
    auto process = m_bundle->prints.get_edited_preset();
    const auto config = Slic3r::PresetBundle::construct_full_config(
        printer, process, m_bundle->project_config, presets, true, std::nullopt);
    json result = json::object();
    for (const auto& key : changed_keys) {
        if (config.has(key)) result[key] = config.opt_serialize(key);
    }
    return result;
}

json Engine::Impl::op_getConfigDef(const json& args) {
    json res = json::object();
    if (args.contains("keys") && args["keys"].is_array()) {
        for (const auto& item : args["keys"]) {
            if (item.is_string()) {
                const std::string key = item.get<std::string>();
                const Slic3r::ConfigOptionDef* def = Slic3r::print_config_def.get(key);
                if (def != nullptr) {
                    res[key] = serialize_option_def(*def);
                }
            }
        }
    } else {
        for (const auto& kv : Slic3r::print_config_def.options) {
            res[kv.first] = serialize_option_def(kv.second);
        }
    }
    return res;
}

json Engine::Impl::op_evaluateRules(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized; call loadVendors first");

    std::string kind;
    if (args.contains("kind") && args["kind"].is_string()) {
        kind = args["kind"].get<std::string>();
    } else {
        throw Slic3r::RuntimeError("evaluateRules requires 'kind' argument");
    }

    int filament_index = 0;
    if (args.contains("filamentIndex") && args["filamentIndex"].is_number()) {
        filament_index = args["filamentIndex"].get<int>();
    }

    Slic3r::DynamicPrintConfig config = m_bundle->full_config();
    config.apply(m_options_override);
    OrcaWeb::add_missing_extruder_reset(config);

    OrcaWeb::RuleContext context;
    context.is_bbl_printer = m_bundle->is_bbl_vendor();

    if (config.has("nozzle_diameter")) {
        const auto* nd = config.option<Slic3r::ConfigOptionFloats>("nozzle_diameter");
        if (nd && !nd->values.empty()) {
            context.extruders_count = static_cast<int>(nd->values.size());
        }
    }

    // Match desktop ConfigManipulation.cpp:515: wxGetApp().preset_bundle->filament_presets.size()
    context.filament_cnt = std::max<int>(1, static_cast<int>(m_bundle->filament_presets.size()));

    if (config.has("printer_model")) {
        context.printer_model = config.opt_string("printer_model");
    } else {
        context.printer_model = m_bundle->printers.get_edited_preset().config.opt_string("printer_model");
    }

    context.support_chamber_temp_control = config.has("support_chamber_temp_control") && config.opt_bool("support_chamber_temp_control");

    bool gcf_is_marlin = config.has("gcode_flavor") && config.option<Slic3r::ConfigOptionEnum<Slic3r::GCodeFlavor>>("gcode_flavor")->value == Slic3r::GCodeFlavor::gcfMarlinFirmware;
    if (gcf_is_marlin) {
        if (const auto* machine_jd = config.option<Slic3r::ConfigOptionFloats>("machine_max_junction_deviation")) {
            context.machine_supports_junction_deviation = !machine_jd->values.empty() && machine_jd->values.front() > 0.0;
        }
    }

    context.single_extruder_multi_material = config.has("single_extruder_multi_material") && config.opt_bool("single_extruder_multi_material");
    context.supports_wipe_tower_2 = !context.is_bbl_printer && config.has("wipe_tower_type") &&
        config.opt_enum<Slic3r::WipeTowerType>("wipe_tower_type") == Slic3r::WipeTowerType::Type2;
    context.purge_in_prime_tower = config.has("purge_in_prime_tower") && config.opt_bool("purge_in_prime_tower");
    context.support_parallel_printheads = config.has("support_parallel_printheads") && config.opt_bool("support_parallel_printheads");
    context.support_multi_bed_types = config.has("support_multi_bed_types") && config.opt_bool("support_multi_bed_types");

    if (config.has("curr_bed_type")) {
        context.curr_bed_type = static_cast<int>(config.opt_enum<Slic3r::BedType>("curr_bed_type"));
    } else if (m_bundle->project_config.has("curr_bed_type")) {
        context.curr_bed_type = static_cast<int>(m_bundle->project_config.opt_enum<Slic3r::BedType>("curr_bed_type"));
    } else {
        context.curr_bed_type = -1;
    }

    for (int i = 0; i < context.filament_cnt; ++i) {
        context.is_mixed_filament.push_back(m_bundle->is_mixed_filament(static_cast<size_t>(i)));
    }

    if (config.has("min_layer_height") && config.has("max_layer_height")) {
        const auto* min_opt = config.option<Slic3r::ConfigOptionFloats>("min_layer_height");
        const auto* max_opt = config.option<Slic3r::ConfigOptionFloats>("max_layer_height");
        if (min_opt && !min_opt->values.empty() && max_opt && !max_opt->values.empty()) {
            context.min_layer_height = *std::min_element(min_opt->values.begin(), min_opt->values.end());
            context.max_layer_height = *std::max_element(max_opt->values.begin(), max_opt->values.end());
        }
    }

    context.variant_index = filament_index;
    context.is_global_config = true;
    context.is_plate_config = false;

    for (const auto* obj : m_model.objects) {
        if (obj && obj->layer_height_profile.get().size() > 4) {
            context.has_variable_layer_height = true;
            break;
        }
    }

    OrcaWeb::RuleResult rule_result;
    if (kind == "print") {
        rule_result = OrcaWeb::evaluate_print_rules(config, context);
    } else if (kind == "printer") {
        rule_result = OrcaWeb::evaluate_printer_rules(config, context);
    } else if (kind == "filament") {
        rule_result = OrcaWeb::evaluate_filament_rules(config, context);
    } else if (kind == "sla_print") {
        rule_result = OrcaWeb::evaluate_sla_print_rules(config, context);
    } else if (kind == "sla_material") {
        rule_result = OrcaWeb::evaluate_sla_material_rules(config, context);
    } else {
        throw Slic3r::RuntimeError("Unknown rule kind: " + kind);
    }

    json fields_json = json::object();
    for (const auto& [k, state] : rule_result.fields) {
        json f = {
            {"enabled", state.enabled},
            {"visible", state.visible}
        };
        if (!state.label.empty()) {
            f["label"] = state.label;
        }
        fields_json[k] = f;
    }

    json fixes_json = json::array();
    for (const auto& fix : rule_result.fixes) {
        fixes_json.push_back({
            {"key", fix.key},
            {"value", fix.value},
            {"reason", fix.reason}
        });
    }

    json messages_json = json::array();
    for (const auto& msg : rule_result.messages) {
        messages_json.push_back(msg);
    }

    json is_mixed_arr = json::array();
    for (bool b : context.is_mixed_filament) {
        is_mixed_arr.push_back(b);
    }

    json context_json = {
        {"is_bbl_printer", context.is_bbl_printer},
        {"support_wrapping_detection", context.support_wrapping_detection},
        {"support_chamber_temp_control", context.support_chamber_temp_control},
        {"machine_supports_junction_deviation", context.machine_supports_junction_deviation},
        {"single_extruder_multi_material", context.single_extruder_multi_material},
        {"supports_wipe_tower_2", context.supports_wipe_tower_2},
        {"purge_in_prime_tower", context.purge_in_prime_tower},
        {"support_parallel_printheads", context.support_parallel_printheads},
        {"support_multi_bed_types", context.support_multi_bed_types},
        {"printer_model", context.printer_model},
        {"filament_cnt", context.filament_cnt},
        {"extruders_count", context.extruders_count},
        {"curr_bed_type", context.curr_bed_type},
        {"is_mixed_filament", is_mixed_arr},
        {"min_layer_height", context.min_layer_height},
        {"max_layer_height", context.max_layer_height},
        {"variant_index", context.variant_index},
        {"is_global_config", context.is_global_config},
        {"is_plate_config", context.is_plate_config},
        {"has_variable_layer_height", context.has_variable_layer_height},
        {"no_warn_mixed_sublayer_variable_layer", context.no_warn_mixed_sublayer_variable_layer}
    };

    return json{
        {"fields", fields_json},
        {"fixes", fixes_json},
        {"messages", messages_json},
        {"context", context_json}
    };
}

json Engine::Impl::op_setOptions(const json& args) {
    json errors = json::array();
    const auto normalized = normalize_options(args.value("options", json::object()), errors);
    if (m_bundle) {
        // Against the state the batch leads to: it may change the nozzle count and the speeds at once.
        Slic3r::DynamicPrintConfig config = m_bundle->full_config();
        config.apply(m_options_override);
        config.apply(normalized);
        for (const auto& key : normalized.keys())
            if (!fits_variants(key, normalized.opt_serialize(key), config))
                errors.push_back({{"key", key}, {"error", "Invalid numeric option value"}, {"code", "invalid_value"}, {"fatal", true}});
    }
    if (!has_fatal_errors(errors)) {
        auto staged = m_options_override;
        staged.apply(normalized);
        m_options_override = std::move(staged);
    }
    return json{{"errors", errors}};
}

// Desktop saves one value per nozzle variant of the system preset (X1C 2, H2D 7). Keep the ones the
// selected printer uses, as mergeFilamentPresets does for filaments. A value that does not have the
// preset's columns, or already has the setup's length, stays as it is.
void Engine::Impl::use_printer_columns(Slic3r::DynamicPrintConfig& options, const json& preset) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
    const std::string kind = preset.at("kind").get<std::string>();
    if (kind != "process" && kind != "printer") throw Slic3r::RuntimeError("Unknown preset kind: " + kind);
    const bool process = kind == "process";
    Slic3r::PresetCollection& collection = process ? m_bundle->prints : static_cast<Slic3r::PresetCollection&>(m_bundle->printers);
    const std::string name = preset.at("name").get<std::string>();
    const auto* system = collection.find_preset(name, false);
    if (!system) throw Slic3r::RuntimeError("Unknown preset: " + name);
    const auto* variants = system->config.option<Slic3r::ConfigOptionStrings>(process ? "print_extruder_variant" : "printer_extruder_variant");
    const size_t columns = variants ? variants->values.size() : 1;

    auto printer = m_bundle->printers.get_edited_preset();
    auto prints = m_bundle->prints.get_edited_preset();
    auto& target = process ? prints : printer;
    target = *system;
    const auto setup = m_bundle->full_config();
    std::vector<std::string> reduced;
    for (const auto& key : options.keys()) {
        const size_t stride = process ? Slic3r::print_options_with_variant.count(key) :
            Slic3r::printer_options_with_variant_1.count(key) ? 1 : 2 * Slic3r::printer_options_with_variant_2.count(key);
        const auto* values = dynamic_cast<const Slic3r::ConfigOptionVectorBase*>(options.option(key));
        const auto* current = dynamic_cast<const Slic3r::ConfigOptionVectorBase*>(setup.option(key));
        if (stride == 0 || !values || values->size() != columns * stride || (current && values->size() == current->size()))
            continue;
        target.config.set_key_value(key, values->clone());
        reduced.push_back(key);
    }
    if (reduced.empty()) return;
    std::vector<Slic3r::Preset> filaments{m_bundle->filaments.get_edited_preset()};
    const auto config = Slic3r::PresetBundle::construct_full_config(
        printer, prints, m_bundle->project_config, filaments, true, std::nullopt);
    for (const auto& key : reduced)
        options.set_key_value(key, config.option(key)->clone());
}

json Engine::Impl::op_normalizeOptions(const json& args) {
    json errors = json::array();
    auto normalized = normalize_options(args.at("options"), errors);
    if (args.contains("preset") && !has_fatal_errors(errors))
        use_printer_columns(normalized, args["preset"]);
    json options = json::object();
    if (!has_fatal_errors(errors))
        for (const auto& key : normalized.keys()) options[key] = normalized.opt_serialize(key);
    return {{"options", options}, {"errors", errors}};
}

json Engine::Impl::op_resolvePreset(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
    const std::string kind = args.at("kind").get<std::string>();
    auto* collection = kind == "printer" ? &m_bundle->printers : kind == "process" ? &m_bundle->prints :
        kind == "filament" ? &m_bundle->filaments : nullptr;
    if (!collection) throw Slic3r::RuntimeError("Unknown preset kind: " + kind);
    const std::string name = args.at("name").get<std::string>();
    const auto* preset = collection->find_preset(name, false);
    if (!preset) throw Slic3r::RuntimeError("Unknown preset: " + name);
    return {{"name", preset->name}};
}


// Parses one desktop preset file (.json or a single-preset .ini) the way desktop loads it,
// including legacy key migration, and returns its options serialized like op_getConfig.
json Engine::Impl::op_parsePreset(const json& args) {
    const std::string format = args.value("format", "json");
    const std::string text = args.at("text").get<std::string>();

    Slic3r::DynamicPrintConfig config;
    Slic3r::ConfigSubstitutionContext ctx(Slic3r::ForwardCompatibilitySubstitutionRule::Enable);
    json meta = json::object();
    if (format == "ini") {
        config.load_from_ini_string(text, Slic3r::ForwardCompatibilitySubstitutionRule::Enable);
    } else {
        // load_from_json() only reads files, so stage the text in MEMFS.
        const std::string path = "/tmp/orca_preset_import.json";
        {
            std::ofstream out(path, std::ios::binary | std::ios::trunc);
            out << text;
        }
        std::map<std::string, std::string> key_values;
        std::string reason;
        const int rc = config.load_from_json(path, ctx, false, key_values, reason);
        std::remove(path.c_str());
        if (rc != 0) throw Slic3r::RuntimeError("Invalid preset JSON: " + reason);
        for (const auto& [key, value] : key_values) meta[key] = value;
    }

    json values = json::object();
    for (const std::string& key : config.keys()) values[key] = config.opt_serialize(key);
    return {{"config", values}, {"meta", meta}, {"droppedKeys", ctx.unrecogized_keys}};
}

json Engine::Impl::op_resetOptions(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");

    auto baseline_config = m_bundle->full_config();
    const auto* colours = baseline_config.option<Slic3r::ConfigOptionStrings>("filament_colour");
    const size_t total_slots = colours ? colours->values.size() : (m_selected_filaments.empty() ? 1 : m_selected_filaments.size());

    if (args.contains("removeFilamentSlot") && !args.at("removeFilamentSlot").is_boolean())
        throw Slic3r::RuntimeError("removeFilamentSlot must be a boolean");
    if (args.value("removeFilamentSlot", false)) {
        // This is a pure projection of supplied project overrides, before the
        // caller changes selected presets and therefore the native slot count.
        if (total_slots < 2 || m_bundle->filament_presets.size() != total_slots)
            throw Slic3r::RuntimeError("Invalid current filament slot count");
        if (!args.contains("filamentIndex") || !args.at("filamentIndex").is_number_integer() ||
            (!args.at("filamentIndex").is_number_unsigned() && args.at("filamentIndex").get<int64_t>() < 0) ||
            args.at("filamentIndex").get<uint64_t>() >= total_slots)
            throw Slic3r::RuntimeError("Invalid filament index");
        if (!args.contains("overrides") || !args.at("overrides").is_object())
            throw Slic3r::RuntimeError("Filament overrides must be an object");
        if (args.contains("baseline") && !args.at("baseline").is_object())
            throw Slic3r::RuntimeError("Preset baseline must be an object");

        const size_t slot = args.at("filamentIndex").get<size_t>();
        json errors = json::array();
        const auto normalized = normalize_options(args.at("overrides"), errors);
        if (has_fatal_errors(errors)) throw Slic3r::RuntimeError("Invalid filament overrides: " + errors.dump());
        const auto projected = project_removed_slot(normalized, total_slots, slot, true);
        json remaining_overrides = json::object();
        for (const auto& key : projected.keys()) remaining_overrides[key] = projected.opt_serialize(key);
        return json{{"filamentOverrides", remaining_overrides}};
    }

    if (args.contains("filamentIndex") && !args.at("filamentIndex").is_null()) {
        if (!args.at("filamentIndex").is_number_integer() || args.at("filamentIndex").get<int64_t>() < 0) {
            throw Slic3r::RuntimeError("Invalid filament index");
        }
        if (args.at("filamentIndex").get<size_t>() >= total_slots) {
            throw Slic3r::RuntimeError("Invalid filament index");
        }
    }
    if (args.contains("layoutIndex") && !args.at("layoutIndex").is_null()) {
        if (!args.at("layoutIndex").is_number_integer() || args.at("layoutIndex").get<int64_t>() < 0) {
            throw Slic3r::RuntimeError("Invalid layout index");
        }
    }

    if (args.empty() || (!args.contains("filamentIndex") && !args.contains("key") && !args.contains("overrides"))) {
        m_options_override.clear();
        return json::object();
    }

    if (args.contains("overrides") && args.contains("filamentIndex")) {
        if (args.at("filamentIndex").is_null()) throw Slic3r::RuntimeError("Invalid filament index");
        if (args.contains("baseline") && !args.at("baseline").is_object())
            throw Slic3r::RuntimeError("Preset baseline must be an object");
        const size_t slot = args.at("filamentIndex").get<size_t>();
        const auto& filament_keys = Slic3r::Preset::filament_options();
        const size_t count = total_slots;
        if (count == 0 || slot >= count) throw Slic3r::RuntimeError("Invalid filament index");

        json remaining_overrides = json::object();
        for (const auto& [key, val] : args["overrides"].items()) {
            if (!Slic3r::print_config_def.has(key)) continue;
            if (key != "filament_colour" && std::find(filament_keys.begin(), filament_keys.end(), key) == filament_keys.end()) {
                remaining_overrides[key] = val;
                continue;
            }

            // Web user presets supply an effective baseline. Resetting one
            // slot against its system parent would overwrite saved values
            // whenever another slot retains an override for the same key.
            if (args.contains("baseline") && args.at("baseline").contains(key))
                baseline_config.set_deserialize_strict(key, args.at("baseline").at(key).get<std::string>());
            const auto* base_opt = baseline_config.option(key);
            if (!base_opt) continue;

            const auto* base_vec = dynamic_cast<const Slic3r::ConfigOptionVectorBase*>(base_opt);
            if (!base_vec) {
                if (slot != 0) {
                    remaining_overrides[key] = val;
                }
                continue;
            }

            std::unique_ptr<Slic3r::ConfigOption> cur_opt(base_opt->clone());
            bool parsed = false;
            try {
                if (val.is_string()) {
                    parsed = cur_opt->deserialize(val.get<std::string>());
                }
            } catch (...) {
                parsed = false;
            }
            if (!parsed) continue;

            auto* cur_vec = dynamic_cast<Slic3r::ConfigOptionVectorBase*>(cur_opt.get());
            if (!cur_vec) continue;

            const size_t stride = (count > 0 && cur_vec->size() >= count && cur_vec->size() % count == 0) ? (cur_vec->size() / count) : 1;
            const size_t start = slot * stride;

            if (start + stride <= cur_vec->size() && start + stride <= base_vec->size()) {
                for (size_t i = 0; i < stride; ++i) {
                    cur_vec->set_at(base_opt, start + i, start + i);
                }
            }

            if (!cur_opt->operator==(*base_opt)) {
                remaining_overrides[key] = cur_opt->serialize();
            }
        }
        return json{{"filamentOverrides", remaining_overrides}};
    }

    if (args.contains("key")) {
        const std::string key = args.at("key").get<std::string>();
        if (!Slic3r::print_config_def.has(key)) throw Slic3r::RuntimeError("Unknown option key");

        if (!args.contains("filamentIndex") && !args.contains("layoutIndex")) {
            m_options_override.erase(key);
            return json::object();
        }

        const bool project_slot = args.contains("filamentIndex") && !args.at("filamentIndex").is_null();
        const size_t slot = project_slot ? args.at("filamentIndex").get<size_t>() : 0;
        const bool has_layout = args.contains("layoutIndex") && !args.at("layoutIndex").is_null();
        const size_t layout_idx = has_layout ? args.at("layoutIndex").get<size_t>() : 0;

        auto* base_opt = baseline_config.option(key);
        if (!base_opt) return json::object();

        auto* cur_opt = m_options_override.option(key);
        if (!cur_opt) return json::object();

        if (has_layout && !project_slot) {
            Slic3r::DynamicPrintConfig current = baseline_config;
            current.apply(m_options_override);
            OrcaWeb::spread_variants(*cur_opt, key, current);
            OrcaWeb::spread_variants(*base_opt, key, current);
        }

        const auto* base_vec = dynamic_cast<const Slic3r::ConfigOptionVectorBase*>(base_opt);
        auto* cur_vec = dynamic_cast<Slic3r::ConfigOptionVectorBase*>(cur_opt);

        const size_t count = total_slots;
        if (project_slot && (count == 0 || slot >= count)) throw Slic3r::RuntimeError("Invalid filament index");

        if (!base_vec || !cur_vec) {
            if (has_layout && layout_idx > 0) throw Slic3r::RuntimeError("Invalid layout index");
            m_options_override.erase(key);
            return json::object();
        }

        const size_t stride = (count > 0 && base_vec->size() >= count && base_vec->size() % count == 0) ? (base_vec->size() / count) : base_vec->size();
        const size_t start = (count > 0 && base_vec->size() >= count && base_vec->size() % count == 0 && project_slot) ? slot * stride : 0;

        if (has_layout && layout_idx >= stride && project_slot) throw Slic3r::RuntimeError("Invalid layout index");
        if (has_layout && layout_idx >= base_vec->size() && !project_slot) throw Slic3r::RuntimeError("Invalid layout index");

        if (has_layout) {
            if (start + layout_idx < cur_vec->size() && start + layout_idx < base_vec->size()) {
                cur_vec->set_at(base_opt, start + layout_idx, start + layout_idx);
            }
        } else if (project_slot) {
            for (size_t i = 0; i < stride && start + i < cur_vec->size() && start + i < base_vec->size(); ++i) {
                cur_vec->set_at(base_opt, start + i, start + i);
            }
        }

        if (cur_opt->operator==(*base_opt)) {
            m_options_override.erase(key);
        }
        return json::object();
    }

    return json::object();
}

namespace {

bool is_step_file(const std::string& path) {
    return boost::algorithm::iends_with(path, ".step") ||
           boost::algorithm::iends_with(path, ".stp");
}

Slic3r::Model read_model_file(const std::string& path, const json& args) {
    if (is_step_file(path)) {
#ifdef SLIC3R_NO_OCCT
        throw Slic3r::RuntimeError("STEP format is not supported in this build (OCCT disabled); "
                                   "tessellate it with the STEP module and use loadStepMesh");
#else
        double linear_deflection = 0.003;
        if (args.contains("linear_deflection")) {
            if (!args["linear_deflection"].is_number()) {
                throw Slic3r::RuntimeError("linear_deflection must be a positive finite number");
            }
            linear_deflection = args["linear_deflection"].get<double>();
        } else if (args.contains("linearDeflection")) {
            if (!args["linearDeflection"].is_number()) {
                throw Slic3r::RuntimeError("linear_deflection must be a positive finite number");
            }
            linear_deflection = args["linearDeflection"].get<double>();
        }

        double angle_deflection = 0.5;
        if (args.contains("angle_deflection")) {
            if (!args["angle_deflection"].is_number()) {
                throw Slic3r::RuntimeError("angle_deflection must be a positive finite number");
            }
            angle_deflection = args["angle_deflection"].get<double>();
        } else if (args.contains("angleDeflection")) {
            if (!args["angleDeflection"].is_number()) {
                throw Slic3r::RuntimeError("angle_deflection must be a positive finite number");
            }
            angle_deflection = args["angleDeflection"].get<double>();
        }

        if (!std::isfinite(linear_deflection) || linear_deflection <= 0.0) {
            throw Slic3r::RuntimeError("linear_deflection must be a positive finite number");
        }
        if (!std::isfinite(angle_deflection) || angle_deflection <= 0.0) {
            throw Slic3r::RuntimeError("angle_deflection must be a positive finite number");
        }

        bool is_split_compound = args.value("is_split_compound", args.value("splitCompound", false));
        return Slic3r::Model::read_from_step(
            path,
            Slic3r::LoadStrategy::AddDefaultInstances | Slic3r::LoadStrategy::LoadModel,
            nullptr,
            nullptr,
            nullptr,
            linear_deflection,
            angle_deflection,
            is_split_compound
        );
#endif
    }
    return Slic3r::Model::read_from_file(
        path,
        nullptr,
        nullptr,
        Slic3r::LoadStrategy::AddDefaultInstances | Slic3r::LoadStrategy::LoadModel
    );
}

} // namespace

json Engine::Impl::op_loadModel(const json& args) {
    std::string path = args.at("path").get<std::string>();
    return commit_loaded_model(read_model_file(path, args), path, true);
}

json Engine::Impl::op_addModel(const json& args) {
    std::string path = args.at("path").get<std::string>();
    return commit_loaded_model(read_model_file(path, args), path, false);
}

namespace {

// Packed tessellation written by the standalone STEP module (wasm/step/main.cpp),
// little endian: "STM1", u32 solid count, then per solid u32 name length, UTF-8
// name, u32 vertex count, u32 triangle count, f32 xyz[vertex count * 3] and
// u32 indices[triangle count * 3].
struct PackedStepSolid {
    std::string           name;
    std::vector<float>    positions;
    std::vector<uint32_t> indices;
};

std::vector<PackedStepSolid> parse_packed_step_mesh(const std::string& bytes) {
    const char* data = bytes.data();
    const uint64_t size = bytes.size();
    uint64_t off = 0;
    auto need = [&](uint64_t n) {
        if (n > size - off)
            throw Slic3r::RuntimeError("Malformed STEP mesh: unexpected end of data");
    };
    auto read_u32 = [&]() {
        need(4);
        const uint8_t* p = reinterpret_cast<const uint8_t*>(data + off);
        off += 4;
        return uint32_t(p[0]) | (uint32_t(p[1]) << 8) | (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24);
    };

    need(4);
    if (std::memcmp(data, "STM1", 4) != 0)
        throw Slic3r::RuntimeError("Malformed STEP mesh: bad magic");
    off = 4;
    const uint32_t solid_count = read_u32();

    std::vector<PackedStepSolid> solids;
    for (uint32_t s = 0; s < solid_count; ++s) {
        PackedStepSolid solid;
        const uint32_t name_length = read_u32();
        need(name_length);
        solid.name.assign(data + off, name_length);
        off += name_length;
        const uint32_t vertex_count = read_u32();
        const uint32_t triangle_count = read_u32();
        const uint64_t position_bytes = uint64_t(vertex_count) * 3 * sizeof(float);
        need(position_bytes);
        solid.positions.resize(size_t(vertex_count) * 3);
        if (position_bytes > 0)
            std::memcpy(solid.positions.data(), data + off, position_bytes);
        off += position_bytes;
        const uint64_t index_bytes = uint64_t(triangle_count) * 3 * sizeof(uint32_t);
        need(index_bytes);
        solid.indices.resize(size_t(triangle_count) * 3);
        if (index_bytes > 0)
            std::memcpy(solid.indices.data(), data + off, index_bytes);
        off += index_bytes;

        for (float v : solid.positions)
            if (!std::isfinite(v))
                throw Slic3r::RuntimeError("Malformed STEP mesh: non-finite vertex position");
        for (uint32_t i : solid.indices)
            if (i >= vertex_count)
                throw Slic3r::RuntimeError("Malformed STEP mesh: vertex index out of range");
        solids.push_back(std::move(solid));
    }
    if (off != size)
        throw Slic3r::RuntimeError("Malformed STEP mesh: trailing data");
    return solids;
}

} // namespace

// Imports the packed mesh of the STEP module. Builds the same Model that
// Step::mesh() produced: one object named after the STEP file and one volume
// per solid, each through TriangleMesh::from_stl.
json Engine::Impl::op_loadStepMesh(const json& args) {
    const std::string path = args.at("path").get<std::string>();
    std::string name = args.at("name").get<std::string>();
    const size_t slash = name.find_last_of("/\\");
    if (slash != std::string::npos)
        name.erase(0, slash + 1);
    if (name.empty())
        throw Slic3r::RuntimeError("loadStepMesh requires the STEP file name");
    const bool replace = args.value("replace", false);

    std::string bytes;
    {
        std::ifstream in(path, std::ios::binary);
        if (!in.is_open())
            throw Slic3r::RuntimeError("Cannot open STEP mesh: " + path);
        std::ostringstream buffer;
        buffer << in.rdbuf();
        bytes = buffer.str();
    }
    // The packed file is only a hand-off from the STEP module; free its MEMFS storage.
    std::remove(path.c_str());
    const std::vector<PackedStepSolid> solids = parse_packed_step_mesh(bytes);
    bytes = std::string();

    const std::string input_file = "/models/" + name;
    Slic3r::Model loaded_model;
    Slic3r::ModelObject* new_object = loaded_model.add_object();
    new_object->name = name;
    new_object->input_file = input_file;
    for (const PackedStepSolid& solid : solids) {
        //BBS: maybe mesh is empty from step file. Don't add
        if (solid.indices.empty())
            continue;
        Slic3r::TriangleMesh triangle_mesh = Slic3r::step_indexed_to_triangle_mesh(
            solid.positions.data(), solid.indices.data(), solid.indices.size() / 3);
        Slic3r::ModelVolume* new_volume = new_object->add_volume(std::move(triangle_mesh));
        new_volume->name = solid.name;
        new_volume->source.input_file = input_file;
        new_volume->source.object_idx = 0;
        new_volume->source.volume_idx = (int)new_object->volumes.size() - 1;
    }
    if (new_object->volumes.empty())
        throw Slic3r::RuntimeError("Meshing of a model file failed or no valid shape.");
    loaded_model.add_default_instances();

    return commit_loaded_model(std::move(loaded_model), path, replace);
}

json Engine::Impl::commit_loaded_model(Slic3r::Model&& loaded_model, const std::string& path, bool replace) {
    if (loaded_model.objects.empty())
        throw Slic3r::RuntimeError("No objects loaded from file: " + path);

    // Imported models bring no calibration G-code: only opening a project keeps a PA pattern.
    for (auto* object : loaded_model.objects)
        object->pa_pattern.clear();

    if (replace) {
        forget_calibration();
        reset_retained_print();
        Slic3r::SeamPlacer::clear_visibility_cache();
        m_model = std::move(loaded_model);

        json objects_arr = json::array();
        for (auto* obj : m_model.objects) {
            // As desktop's load_model_objects: an imported mesh lands on the bed. Slicing leaves sunk objects down.
            OrcaEngine::dropToBed(*obj);
            Slic3r::Vec3d sz = obj->bounding_box_exact().size();
            objects_arr.push_back({
                {"id", obj->id().id},
                {"name", obj->name},
                {"instances", obj->instances.size()},
                {"volumes", obj->volumes.size()},
                {"size", {sz.x(), sz.y(), sz.z()}}
            });
        }
        return json{{"objects", objects_arr}};
    }

    json objects_arr = json::array();
    for (const auto* obj : loaded_model.objects) {
        Slic3r::ModelObject* new_obj = m_model.add_object(*obj);
        if (new_obj->instances.empty()) {
            new_obj->add_instance();
        }
        // Like the desktop's file loading: mesh centered on the object origin,
        // so gizmo rotation and scale pivot on the object's center.
        new_obj->center_around_origin();
        OrcaEngine::dropToBed(*new_obj);

        Slic3r::Vec3d sz = new_obj->bounding_box_exact().size();
        objects_arr.push_back({
            {"id", new_obj->id().id},
            {"name", new_obj->name},
            {"instances", new_obj->instances.size()},
            {"volumes", new_obj->volumes.size()},
            {"size", {sz.x(), sz.y(), sz.z()}}
        });
    }

    return json{{"objects", objects_arr}};
}

json Engine::Impl::op_listObjects(const json& /*args*/) {
    json objects_arr = json::array();
    for (const auto* obj : m_model.objects) {
        if (!obj) continue;
        json instances_arr = json::array();
        for (const auto* inst : obj->instances) {
            if (!inst) continue;
            Slic3r::Vec3d offset = inst->get_offset();
            Slic3r::Vec3d rotation = inst->get_rotation();
            Slic3r::Vec3d scale = inst->get_scaling_factor();
            Slic3r::Vec3d mirror = inst->get_mirror();
            instances_arr.push_back({
                {"id", inst->id().id},
                {"mirror", {mirror.x(), mirror.y(), mirror.z()}},
                {"offset", {offset.x(), offset.y(), offset.z()}},
                {"rotation", {rotation.x(), rotation.y(), rotation.z()}},
                {"scale", {scale.x(), scale.y(), scale.z()}}
            });
        }
        Slic3r::Vec3d sz = obj->bounding_box_exact().size();
        objects_arr.push_back({
            {"id", obj->id().id},
            {"name", obj->name},
            {"volumes", obj->volumes.size()},
            {"instances", instances_arr},
            {"size", {sz.x(), sz.y(), sz.z()}}
        });
    }
    return objects_arr;
}

json Engine::Impl::op_getMesh(const json& args) {
    size_t object_id = 0;
    if (args.contains("objectId")) {
        object_id = args["objectId"].get<size_t>();
    } else if (args.contains("id")) {
        object_id = args["id"].get<size_t>();
    } else {
        throw Slic3r::RuntimeError("getMesh requires objectId");
    }

    const Slic3r::ModelObject* obj = nullptr;
    for (const auto* o : m_model.objects) {
        if (o && o->id().id == object_id) {
            obj = o;
            break;
        }
    }
    if (!obj) {
        throw Slic3r::RuntimeError("Object not found: " + std::to_string(object_id));
    }

    Slic3r::TriangleMesh mesh;
    json volumes_meta = json::array();
    const bool for_viewer = args.value("forViewer", false);
    for (const Slic3r::ModelVolume* v : obj->volumes) {
        if (v && (for_viewer || v->is_model_part())) {
            uint32_t first_facet = static_cast<uint32_t>(mesh.its.indices.size());
            uint32_t first_vertex = static_cast<uint32_t>(mesh.its.vertices.size());
            Slic3r::TriangleMesh vol_mesh(v->mesh());
            if (!for_viewer) vol_mesh.transform(v->get_matrix());
            mesh.merge(vol_mesh);
            uint32_t facet_count = static_cast<uint32_t>(vol_mesh.its.indices.size());
            volumes_meta.push_back({
                {"volumeId", v->id().id},
                {"firstFacet", first_facet},
                {"facetCount", facet_count}
            });
            if (for_viewer) {
                auto& meta = volumes_meta.back();
                meta.update(OrcaWasm::getVolume(m_model, {{"objectId", object_id}, {"volumeId", v->id().id}}));
                meta["firstVertex"] = first_vertex;
                meta["vertexCount"] = vol_mesh.its.vertices.size();
            }
        }
    }
    if (mesh.empty() && !for_viewer) {
        volumes_meta = json::array();
        for (const Slic3r::ModelVolume* v : obj->volumes) {
            if (v) {
                uint32_t first_facet = static_cast<uint32_t>(mesh.its.indices.size());
                Slic3r::TriangleMesh vol_mesh(v->mesh());
                vol_mesh.transform(v->get_matrix());
                mesh.merge(vol_mesh);
                uint32_t facet_count = static_cast<uint32_t>(vol_mesh.its.indices.size());
                volumes_meta.push_back({
                    {"volumeId", v->id().id},
                    {"firstFacet", first_facet},
                    {"facetCount", facet_count}
                });
            }
        }
    }

    uint32_t vertex_count = static_cast<uint32_t>(mesh.its.vertices.size());
    uint32_t triangle_count = static_cast<uint32_t>(mesh.its.indices.size());

    std::string out_dir = "/out";
    std::filesystem::create_directories(out_dir);
    std::string out_path = out_dir + "/mesh_" + std::to_string(object_id) + (for_viewer ? "_viewer.bin" : ".bin");

    std::ofstream os(out_path, std::ios::binary);
    if (!os.is_open()) {
        throw Slic3r::RuntimeError("Failed to open file for writing: " + out_path);
    }

    uint32_t header[4] = {
        0x4D455348, // MESH
        vertex_count,
        triangle_count,
        0
    };
    os.write(reinterpret_cast<const char*>(header), sizeof(header));

    if (vertex_count > 0) {
        os.write(reinterpret_cast<const char*>(mesh.its.vertices.data()), vertex_count * 3 * sizeof(float));
    }

    if (triangle_count > 0) {
        os.write(reinterpret_cast<const char*>(mesh.its.indices.data()), triangle_count * 3 * sizeof(uint32_t));
    }
    os.close();

    return json{
        {"path", out_path},
        {"vertexCount", vertex_count},
        {"triangleCount", triangle_count},
        {"volumes", volumes_meta}
    };
}

json Engine::Impl::op_setInstanceTransform(const json& args) {
    size_t object_id = 0;
    if (args.contains("objectId")) {
        object_id = args["objectId"].get<size_t>();
    } else if (args.contains("id")) {
        object_id = args["id"].get<size_t>();
    } else {
        throw Slic3r::RuntimeError("setInstanceTransform requires objectId");
    }

    size_t instance_id = 0;
    if (args.contains("instanceId")) {
        instance_id = args["instanceId"].get<size_t>();
    } else {
        throw Slic3r::RuntimeError("setInstanceTransform requires instanceId");
    }

    Slic3r::ModelObject* obj = nullptr;
    for (auto* o : m_model.objects) {
        if (o && o->id().id == object_id) {
            obj = o;
            break;
        }
    }
    if (!obj) {
        throw Slic3r::RuntimeError("Object not found: " + std::to_string(object_id));
    }

    Slic3r::ModelInstance* inst = nullptr;
    for (auto* i : obj->instances) {
        if (i && i->id().id == instance_id) {
            inst = i;
            break;
        }
    }
    if (!inst) {
        throw Slic3r::RuntimeError("Instance not found: " + std::to_string(instance_id));
    }

    const bool was_sunk = obj->instance_bounding_box(*inst).min.z() < Slic3r::SINKING_Z_THRESHOLD;
    const double z_before = inst->get_offset(Slic3r::Z);

    // Setting the scale rebuilds the matrix from the rotation and positive factors, which would undo a mirror.
    const Slic3r::Vec3d mirror = inst->get_mirror();
    if (args.contains("offset") && !args["offset"].is_null()) {
        inst->set_offset(parse_vec3d(args["offset"]));
    }
    if (args.contains("rotation") && !args["rotation"].is_null()) {
        inst->set_rotation(parse_vec3d(args["rotation"]));
    }
    if (args.contains("scale") && !args["scale"].is_null()) {
        const auto& s = args["scale"];
        if (s.is_number()) {
            double v = s.get<double>();
            inst->set_scaling_factor(Slic3r::Vec3d(v, v, v));
        } else {
            inst->set_scaling_factor(parse_vec3d(s));
        }
        inst->set_mirror(mirror);
    }

    settle_instance(*obj, *inst, was_sunk, z_before);
    return json::object();
}

json Engine::Impl::op_deleteObject(const json& args) {
    size_t object_id = 0;
    if (args.contains("objectId")) {
        object_id = args["objectId"].get<size_t>();
    } else if (args.contains("id")) {
        object_id = args["id"].get<size_t>();
    } else {
        throw Slic3r::RuntimeError("deleteObject requires objectId");
    }

    bool deleted = m_model.delete_object(Slic3r::ObjectID(object_id));
    if (!deleted) {
        throw Slic3r::RuntimeError("Object not found: " + std::to_string(object_id));
    }
    if (m_model.objects.empty()) {
        reset_retained_print();
    }
    return json::object();
}

// Moves an object to another position in the model's object list (the order of the Objects list and of by-object printing).
json Engine::Impl::op_moveObject(const json& args) {
    const size_t object_id = args.at("objectId").get<size_t>();
    const int to_index = args.at("toIndex").get<int>();

    auto& objects = m_model.objects;
    auto it = std::find_if(objects.begin(), objects.end(), [&](const Slic3r::ModelObject* o) { return o && o->id().id == object_id; });
    if (it == objects.end()) throw Slic3r::RuntimeError("Object not found: " + std::to_string(object_id));

    Slic3r::ModelObject* obj = *it;
    objects.erase(it);
    const size_t target = static_cast<size_t>(std::clamp(to_index, 0, static_cast<int>(objects.size())));
    objects.insert(objects.begin() + target, obj);
    return {{"index", target}};
}

json Engine::Impl::op_duplicateInstance(const json& args) {
    size_t object_id = 0;
    if (args.contains("objectId")) {
        object_id = args["objectId"].get<size_t>();
    } else if (args.contains("id")) {
        object_id = args["id"].get<size_t>();
    } else {
        throw Slic3r::RuntimeError("duplicateInstance requires objectId");
    }

    size_t instance_id = 0;
    if (args.contains("instanceId")) {
        instance_id = args["instanceId"].get<size_t>();
    } else {
        throw Slic3r::RuntimeError("duplicateInstance requires instanceId");
    }

    Slic3r::ModelObject* obj = nullptr;
    for (auto* o : m_model.objects) {
        if (o && o->id().id == object_id) {
            obj = o;
            break;
        }
    }
    if (!obj) {
        throw Slic3r::RuntimeError("Object not found: " + std::to_string(object_id));
    }

    const Slic3r::ModelInstance* inst = nullptr;
    for (const auto* i : obj->instances) {
        if (i && i->id().id == instance_id) {
            inst = i;
            break;
        }
    }
    if (!inst) {
        throw Slic3r::RuntimeError("Instance not found: " + std::to_string(instance_id));
    }

    Slic3r::ModelInstance* new_inst = obj->add_instance(*inst);
    place_copies({new_inst});
    return json{
        {"instanceId", new_inst->id().id},
        {"id", new_inst->id().id}
    };
}

json Engine::Impl::op_mirrorInstance(const json& args) {
    if (!args.contains("objectId") || !args.contains("instanceId") || !args.contains("axis"))
        throw Slic3r::RuntimeError("mirrorInstance requires objectId, instanceId and axis (0, 1 or 2)");
    const size_t object_id = args["objectId"].get<size_t>();
    const size_t instance_id = args["instanceId"].get<size_t>();
    const int axis = args["axis"].get<int>();
    if (axis < 0 || axis > 2)
        throw Slic3r::RuntimeError("mirrorInstance axis must be 0, 1 or 2");

    Slic3r::ModelObject* obj = nullptr;
    for (auto* o : m_model.objects)
        if (o && o->id().id == object_id) { obj = o; break; }
    if (!obj)
        throw Slic3r::RuntimeError("Object not found: " + std::to_string(object_id));
    Slic3r::ModelInstance* inst = nullptr;
    for (auto* i : obj->instances)
        if (i && i->id().id == instance_id) { inst = i; break; }
    if (!inst)
        throw Slic3r::RuntimeError("Instance not found: " + std::to_string(instance_id));

    // Mirror in the object's own axes by composing with a reflection, so a second call restores the instance. (A mirrored
    // matrix has several equal decompositions into rotation, scale and signs, so the signs alone cannot be toggled.)
    const bool was_sunk = obj->instance_bounding_box(*inst).min.z() < Slic3r::SINKING_Z_THRESHOLD;
    const double z_before = inst->get_offset(Slic3r::Z);
    Slic3r::Vec3d flip(1., 1., 1.);
    flip(axis) = -1.;
    Slic3r::Transform3d matrix = inst->get_matrix() * Eigen::Scaling(flip);
    inst->set_transformation(Slic3r::Geometry::Transformation(matrix));

    settle_instance(*obj, *inst, was_sunk, z_before);
    return json::object();
}

json Engine::Impl::op_copySelection(const json& args) {
    const auto find_source = [&](size_t id) {
        for (auto* object : m_model.objects)
            if (object->id().id == id) return object;
        throw Slic3r::RuntimeError("Clipboard object not found");
    };
    std::unordered_map<size_t, std::unordered_set<size_t>> selection;
    for (const auto& ref : args.at("instances"))
        selection[ref.at("objectId").get<size_t>()].insert(ref.at("instanceId").get<size_t>());
    Slic3r::Model snapshot;
    std::vector<size_t> object_order;
    for (const auto* object : m_model.objects)
        if (selection.count(object->id().id)) object_order.push_back(object->id().id);
    if (object_order.size() != selection.size()) throw Slic3r::RuntimeError("Clipboard object not found");
    for (size_t object_id : object_order) {
        const auto& selected_instances = selection.at(object_id);
        auto* source = find_source(object_id);
        for (size_t id : selected_instances)
            if (std::none_of(source->instances.begin(), source->instances.end(), [id](const auto* instance) { return instance->id().id == id; }))
                throw Slic3r::RuntimeError("Clipboard instance not found");
        auto* copy = snapshot.add_object(*source);
        for (size_t i = source->instances.size(); i-- > 0;)
            if (selected_instances.count(source->instances[i]->id().id) == 0) copy->delete_instance(i);
    }
    m_clipboard = std::move(snapshot);
    if (args.value("cut", false)) {
        for (const auto& entry : selection) {
            auto* source = find_source(entry.first);
            for (size_t i = source->instances.size(); i-- > 0;)
                if (entry.second.count(source->instances[i]->id().id)) source->delete_instance(i);
            if (source->instances.empty()) m_model.delete_object(source);
        }
        // As after a delete: a print kept of nothing holds its layers for no one.
        if (m_model.objects.empty())
            reset_retained_print();
    }
    return json{{"objects", m_clipboard.objects.size()}};
}

json Engine::Impl::op_pasteSelection(const json& args) {
    const auto offset = args.value("offset", std::vector<double>{20, 20, 0});
    if (offset.size() != 3 || !std::all_of(offset.begin(), offset.end(), [](double value) { return std::isfinite(value); }))
        throw Slic3r::RuntimeError("Invalid paste offset");
    json ids = json::array();
    std::vector<const Slic3r::ModelInstance*> copies;
    for (const auto* object : m_clipboard.objects) {
        auto* copy = m_model.add_object(*object);
        copy->translate_instances(Slic3r::Vec3d(offset[0], offset[1], offset[2]));
        ids.push_back(copy->id().id);
        copies.insert(copies.end(), copy->instances.begin(), copy->instances.end());
    }
    place_copies(copies);
    return json{{"objectIds", ids}};
}

json Engine::Impl::op_cloneObject(const json& args) {
    if (!args.contains("objectId"))
        throw Slic3r::RuntimeError("cloneObject requires objectId");
    const size_t object_id = args["objectId"].get<size_t>();
    Slic3r::ModelObject* source = nullptr;
    for (auto* o : m_model.objects)
        if (o && o->id().id == object_id) { source = o; break; }
    if (!source)
        throw Slic3r::RuntimeError("Object not found: " + std::to_string(object_id));

    // A full copy: volumes, settings, painting and every instance, as an independent object.
    Slic3r::ModelObject* copy = m_model.add_object(*source);
    place_copies({copy->instances.begin(), copy->instances.end()});
    return json{{"objectId", copy->id().id}, {"id", copy->id().id}};
}

json Engine::Impl::op_exportModel(const json& args) {
    const std::string format = args.value("format", "stl");
    if (format != "stl" && format != "3mf")
        throw Slic3r::RuntimeError("Unsupported model export format");
    const std::string path = args.value("path", "/out/model." + format);
    const size_t object_id = args.value("objectId", size_t(0));
    const int plate_index = args.value("plateIndex", -1);
    std::unordered_set<size_t> instance_ids;
    Slic3r::Vec3d origin = Slic3r::Vec3d::Zero();
    if (plate_index >= 0) {
        if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
        Slic3r::DynamicPrintConfig config = m_bundle->full_config();
        config.apply(m_options_override);
        OrcaEngine::listPlates(m_model, m_plate_data, config);
        if (static_cast<size_t>(plate_index) >= m_plate_data.size())
            throw Slic3r::RuntimeError("Plate not found");
        for (const auto& pair : m_plate_data[plate_index]->objects_and_instances)
            instance_ids.insert(m_model.objects[pair.first]->instances[pair.second]->id().id);
        double width, depth, height;
        OrcaEngine::getBedDimensions(config, width, depth, height);
        origin = OrcaEngine::computePlateOrigin(plate_index, m_plate_data.size(), width, depth);
    }
    Slic3r::Model selected;
    for (const auto* object : m_model.objects) {
        if (object_id != 0 && object->id().id != object_id) continue;
        auto* copy = selected.add_object(*object);
        for (size_t i = object->instances.size(); i-- > 0;) {
            if (plate_index >= 0 && instance_ids.count(object->instances[i]->id().id) == 0)
                copy->delete_instance(i);
            else
                copy->instances[i]->set_offset(copy->instances[i]->get_offset() - origin);
        }
        if (copy->instances.empty()) selected.delete_object(copy->id());
    }
    if (selected.objects.empty()) throw Slic3r::RuntimeError("No objects to export");
    // Native mesh export applies volume/instance transforms, including mirroring, and excludes modifiers.
    const bool written = format == "stl"
        ? Slic3r::store_stl(path.c_str(), &selected, true)
        : Slic3r::store_3mf(path.c_str(), &selected, nullptr, false);
    if (!written) throw Slic3r::RuntimeError("Model export failed");
    return json{{"path", path}, {"objects", selected.objects.size()}};
}

// Place only the imported group. Existing instances must retain their transforms
// unless the caller explicitly requests a full plate arrangement.
json Engine::Impl::op_placeObjects(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
    const auto ids = args.at("objectIds").get<std::unordered_set<size_t>>();
    Slic3r::BoundingBoxf3 bounds;
    std::vector<Slic3r::ModelObject*> objects;
    for (auto* object : m_model.objects) {
        if (ids.count(object->id().id) == 0) continue;
        objects.push_back(object);
        bounds.merge(object->bounding_box_exact());
    }
    if (!bounds.defined) throw Slic3r::RuntimeError("No imported objects to place");
    auto config = m_bundle->full_config();
    config.apply(m_options_override);
    Slic3r::BoundingBoxf bed;
    if (const auto* shape = config.opt<Slic3r::ConfigOptionPoints>("printable_area"))
        for (const auto& point : shape->values) bed.merge(point);
    const int plate_index = args.value("plateIndex", 0);
    if (plate_index < 0 || static_cast<size_t>(plate_index) >= std::max(size_t(1), m_plate_data.size()))
        throw Slic3r::RuntimeError("Invalid plate index");
    double width = 256, depth = 256, height = 256;
    OrcaEngine::getBedDimensions(config, width, depth, height);
    const auto origin = OrcaEngine::computePlateOrigin(plate_index, std::max(size_t(1), m_plate_data.size()), width, depth);
    const Slic3r::Vec2d center = bed.defined ? bed.center() : Slic3r::Vec2d(width / 2, depth / 2);
    const Slic3r::Vec3d delta(center.x() + origin.x() - bounds.center().x(),
                              center.y() + origin.y() - bounds.center().y(), -bounds.min.z());
    for (auto* object : objects) object->translate_instances(delta);
    return json{{"placed", objects.size()}};
}

json Engine::Impl::op_arrange(const json& args) {
    if (m_model.objects.empty())
        throw Slic3r::RuntimeError("No model loaded");
    if (!m_bundle)
        throw Slic3r::RuntimeError("Preset bundle not initialized");

    Slic3r::DynamicPrintConfig config = m_bundle->full_config();
    config.apply(m_options_override);

    bool use_bed = args.value("useBed", false);
    int plate_index = args.value("plateIndex", -1);

    std::unordered_set<size_t> locked_instances;
    if (args.contains("lockedOrientations") && args["lockedOrientations"].is_array()) {
        for (const auto& el : args["lockedOrientations"]) {
            if (el.is_number()) locked_instances.insert(el.get<size_t>());
        }
    }

    Slic3r::BoundingBoxf bed_bbox;
    if (const auto *bed_shape_opt = config.opt<Slic3r::ConfigOptionPoints>("printable_area");
        bed_shape_opt && !bed_shape_opt->values.empty()) {
        for (const auto &p : bed_shape_opt->values)
            bed_bbox.merge(p);
    }
    Slic3r::Vec2d bed_center = bed_bbox.defined ? bed_bbox.center() : Slic3r::Vec2d(100.0, 100.0);

    Slic3r::Vec3d plate_origin = {0, 0, 0};
    if (plate_index >= 0) {
        double bed_w = 256.0, bed_d = 256.0, bed_h = 256.0;
        OrcaEngine::getBedDimensions(config, bed_w, bed_d, bed_h);
        size_t total_plates = std::max(static_cast<size_t>(plate_index + 1), m_plate_data.size());
        if (total_plates == 0) total_plates = 1;
        plate_origin = OrcaEngine::computePlateOrigin(plate_index, total_plates, bed_w, bed_d);

        bed_center += Slic3r::Vec2d(plate_origin.x(), plate_origin.y());

        while (m_plate_data.size() < total_plates) {
            auto* pd = new Slic3r::PlateData();
            pd->plate_index = static_cast<int>(m_plate_data.size());
            pd->plate_name = "Plate " + std::to_string(pd->plate_index + 1);
            m_plate_data.push_back(pd);
        }
        OrcaEngine::assignInstancesToPlates(m_model, m_plate_data, config);
    }

    if (!use_bed && plate_index < 0 && locked_instances.empty()) {
        m_model.center_instances_around_point(bed_center);
        Slic3r::arrange_objects(m_model, Slic3r::InfiniteBed{Slic3r::Point::new_scale(bed_center.x(), bed_center.y())},
                                Slic3r::ArrangeParams{Slic3r::scaled(Slic3r::min_object_distance(config))});
        return json::object();
    }

    Slic3r::ModelInstancePtrs instances;
    auto input = Slic3r::get_arrange_polys(m_model, instances);
    if (plate_index >= 0) {
        // get_arrange_polys includes non-printable instances too. Filter both
        // parallel arrays explicitly so other plates retain their transforms.
        std::unordered_set<size_t> allowed_instances;
        for (const auto& pair : m_plate_data[plate_index]->objects_and_instances)
            allowed_instances.insert(m_model.objects[pair.first]->instances[pair.second]->id().id);
        for (size_t i = instances.size(); i-- > 0;) {
            if (allowed_instances.count(instances[i]->id().id) == 0) {
                instances.erase(instances.begin() + i);
                input.erase(input.begin() + i);
            }
        }
    }

    for (size_t i = 0; i < instances.size(); ++i) {
        if (locked_instances.count(instances[i]->id().id)) {
            input[i].orientation_locked = true;
        }
    }

    // Optional spacing (mm) between objects, replacing the one derived from the print settings.
    const double spacing_mm = args.contains("spacing") && args["spacing"].is_number() ? std::max(0.0, args["spacing"].get<double>()) : -1.0;
    Slic3r::ArrangeParams params{Slic3r::scaled(spacing_mm >= 0.0 ? spacing_mm : Slic3r::min_object_distance(config))};
    params.allow_rotations = args.value("allowRotations", false);
    Slic3r::arrangement::update_selected_items_inflation(input, &config, params);

    if (use_bed) {
        Slic3r::Points bed_points = Slic3r::get_bed_shape(config);
        if (bed_points.empty()) {
            if (const auto *bed_shape_opt = config.opt<Slic3r::ConfigOptionPoints>("printable_area");
                bed_shape_opt && !bed_shape_opt->values.empty()) {
                for (const auto &p : bed_shape_opt->values)
                    bed_points.emplace_back(Slic3r::Point::new_scale(p.x(), p.y()));
            }
        }
        if (plate_index >= 0) {
            Slic3r::Point shift = Slic3r::Point::new_scale(plate_origin.x(), plate_origin.y());
            for (auto& p : bed_points) {
                p += shift;
            }
        }

        if (bed_points.size() >= 3) {
            Slic3r::arrangement::arrange(input, bed_points, params);
        } else {
            Slic3r::arrangement::arrange(input, Slic3r::InfiniteBed{Slic3r::Point::new_scale(bed_center.x(), bed_center.y())}, params);
        }
    } else {
        Slic3r::arrangement::arrange(input, Slic3r::InfiniteBed{Slic3r::Point::new_scale(bed_center.x(), bed_center.y())}, params);
    }

    Slic3r::apply_arrange_polys(input, instances, Slic3r::throw_if_out_of_bed);

    return json::object();
}

json Engine::Impl::op_openProject(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized; call loadVendors first");
    reset_retained_print();
    Slic3r::SeamPlacer::clear_visibility_cache();
    json res = OrcaEngine::op_openProject(args, m_model, m_bundle, m_options_override, m_selected_printer, m_selected_process, m_selected_filaments, m_plate_data);
    // Undo reopens what was saved here, with its typed values; the user's project stays the one read before.
    if (m_bundle && !m_saved_paths.count(args.value("path", ""))) {
        m_project_values = m_bundle->full_config();
        m_project_values.apply(m_options_override);
    }
    forget_calibration();
    adopt_pattern_blocks(m_model, m_plate_data);
    if (place_pattern_blocks())
        res["warnings"].push_back({{"key", "pa_pattern"},
            {"warning", "A pressure advance pattern without its handle object was removed."}});
    return res;
}

json Engine::Impl::op_saveProject(const json& args) {
    json res = OrcaEngine::op_saveProject(args, m_model, m_bundle, m_options_override, m_plate_data);
    m_saved_paths.insert(args.at("path").get<std::string>());
    return res;
}

json Engine::Impl::op_getObjectTree(const json& args) {
    return OrcaWasm::getObjectTree(m_model, args);
}

json Engine::Impl::op_addVolume(const json& args) {
    return OrcaWasm::addVolume(m_model, args);
}

json Engine::Impl::op_moveVolume(const json& args) {
    return OrcaWasm::moveVolume(m_model, args);
}

json Engine::Impl::op_deleteVolume(const json& args) {
    return OrcaWasm::deleteVolume(m_model, args);
}

// Print::apply takes over a new name without invalidating the G-code export, which prints it.
json Engine::Impl::op_renameObject(const json& args) {
    json res = OrcaWasm::renameObject(m_model, args);
    for (auto& slot : m_slots)
        slot.clear_export();
    return res;
}

json Engine::Impl::op_renameVolume(const json& args) {
    json res = OrcaWasm::renameVolume(m_model, args);
    for (auto& slot : m_slots)
        slot.clear_export();
    return res;
}

json Engine::Impl::op_setObjectConfig(const json& args) {
    Slic3r::DynamicPrintConfig config = m_bundle ? m_bundle->full_config() : Slic3r::DynamicPrintConfig();
    config.apply(m_options_override);
    return OrcaWasm::setObjectConfig(m_model, args, config);
}

json Engine::Impl::op_resetObjectConfig(const json& args) {
    return OrcaWasm::resetObjectConfig(m_model, args);
}

json Engine::Impl::op_setLayerRanges(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
    Slic3r::DynamicPrintConfig config = m_bundle->full_config();
    config.apply(m_options_override);
    const json result = OrcaWasm::setLayerRanges(m_model, args, config);
    if (result.at("errors").empty())
        reset_retained_print();
    return result;
}

json Engine::Impl::op_setVolumeExtruder(const json& args) {
    return OrcaWasm::setVolumeExtruder(m_model, args);
}

json Engine::Impl::op_mergeObjects(const json& args) {
    if (!m_bundle) {
        return OrcaWasm::mergeObjects(m_model, args, &m_plate_data, nullptr);
    }
    Slic3r::DynamicPrintConfig config = m_bundle->full_config();
    config.apply(m_options_override);
    return OrcaWasm::mergeObjects(m_model, args, &m_plate_data, &config);
}

json Engine::Impl::op_setVolumeType(const json& args) {
    return OrcaWasm::setVolumeType(m_model, args);
}

json Engine::Impl::op_listPlates(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
    Slic3r::DynamicPrintConfig config = m_bundle->full_config();
    config.apply(m_options_override);
    return OrcaEngine::listPlates(m_model, m_plate_data, config);
}

json Engine::Impl::op_addPlate(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
    Slic3r::DynamicPrintConfig config = m_bundle->full_config();
    config.apply(m_options_override);
    return OrcaEngine::addPlate(args, m_model, m_plate_data, config);
}

json Engine::Impl::op_duplicatePlate(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
    auto config = m_bundle->full_config();
    config.apply(m_options_override);
    return OrcaEngine::duplicatePlate(args, m_model, m_plate_data, config);
}

json Engine::Impl::op_deletePlate(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
    Slic3r::DynamicPrintConfig config = m_bundle->full_config();
    config.apply(m_options_override);
    const size_t count = m_plate_data.size();
    json res = OrcaEngine::deletePlate(args, m_model, m_plate_data, config);
    // Wipe tower positions are stored per plate, and a plate without its own takes the first. Every
    // plate gets its position before the removed one's is dropped, as desktop does.
    const size_t removed = args.contains("plateIndex") ? args["plateIndex"].get<size_t>() : args.at("index").get<size_t>();
    for (Slic3r::DynamicPrintConfig* options : { &m_bundle->project_config, &m_options_override })
        for (const char* key : { "wipe_tower_x", "wipe_tower_y" })
            if (auto* positions = options->opt<Slic3r::ConfigOptionFloats>(key); positions && !positions->values.empty()) {
                const double first = positions->values.front();
                positions->values.resize(std::max(count, positions->values.size()), first);
                if (removed < positions->values.size() && positions->values.size() > 1)
                    positions->values.erase(positions->values.begin() + removed);
            }
    reset_retained_print();
    return res;
}

json Engine::Impl::op_setPlateConfig(const json& args) {
    return OrcaEngine::setPlateConfig(args, m_plate_data);
}
json Engine::Impl::op_getSupportPainting(const json& args) {
    return OrcaWasm::getSupportPainting(m_model, args);
}

json Engine::Impl::op_setSupportPainting(const json& args) {
    return OrcaWasm::setSupportPainting(m_model, args);
}

json Engine::Impl::op_clearSupportPainting(const json& args) {
    return OrcaWasm::clearSupportPainting(m_model, args);
}
json Engine::Impl::op_getSeamPainting(const json& args) {
    return OrcaWasm::getSeamPainting(m_model, args);
}

json Engine::Impl::op_setSeamPainting(const json& args) {
    return OrcaWasm::setSeamPainting(m_model, args);
}

json Engine::Impl::op_clearSeamPainting(const json& args) {
    return OrcaWasm::clearSeamPainting(m_model, args);
}

json Engine::Impl::op_cutObject(const json& args) {
    Slic3r::DynamicPrintConfig config = m_bundle ? m_bundle->full_config() : Slic3r::DynamicPrintConfig();
    return OrcaWasm::cutObject(m_model, m_plate_data, config, args);
}
json Engine::Impl::op_cutObjectWithConnectors(const json& args) {
    Slic3r::DynamicPrintConfig config = m_bundle ? m_bundle->full_config() : Slic3r::DynamicPrintConfig();
    return OrcaWasm::cutObjectWithConnectors(m_model, m_plate_data, config, args);
}

json Engine::Impl::op_getMeshHealth(const json& args) {
    return OrcaWasm::getMeshHealth(m_model, args);
}

json Engine::Impl::op_checkMeshHealth(const json& args) {
    return OrcaWasm::checkMeshHealth(m_model, args);
}

json Engine::Impl::op_repairObject(const json& args) {
    return OrcaWasm::repairObject(m_model, args);
}

json Engine::Impl::op_repairMesh(const json& args) {
    return OrcaWasm::repairMesh(m_model, args);
}

json Engine::Impl::op_paintStroke(const json& args) { return OrcaWasm::paintStroke(m_model, args); }
json Engine::Impl::op_getPaintOverlay(const json& args) { return OrcaWasm::getPaintOverlay(m_model, args); }
json Engine::Impl::op_getPaintData(const json& args) { return OrcaWasm::getPaintData(m_model, args); }
json Engine::Impl::op_setPaintData(const json& args) { return OrcaWasm::setPaintData(m_model, args); }
json Engine::Impl::op_clearPaint(const json& args) { return OrcaWasm::clearPaint(m_model, args); }

Slic3r::DynamicPrintConfig Engine::Impl::layer_config() const {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
    Slic3r::DynamicPrintConfig config = m_bundle->full_config();
    config.apply(m_options_override);
    return config;
}

json Engine::Impl::op_getLayerHeightProfile(const json& args) { return OrcaWasm::getLayerHeightProfile(m_model, layer_config(), args); }
json Engine::Impl::op_setLayerHeightProfile(const json& args) { return OrcaWasm::setLayerHeightProfile(m_model, layer_config(), args); }
json Engine::Impl::op_adaptiveLayerHeights(const json& args) { return OrcaWasm::adaptiveLayerHeights(m_model, layer_config(), args); }
json Engine::Impl::op_smoothLayerHeights(const json& args) { return OrcaWasm::smoothLayerHeights(m_model, layer_config(), args); }
json Engine::Impl::op_adjustLayerHeights(const json& args) { return OrcaWasm::adjustLayerHeights(m_model, layer_config(), args); }
json Engine::Impl::op_resetLayerHeights(const json& args) { return OrcaWasm::resetLayerHeights(m_model, layer_config(), args); }
json Engine::Impl::op_getObjectLayers(const json& args) { return OrcaWasm::getObjectLayers(m_model, layer_config(), args); }
json Engine::Impl::op_addText(const json& args) {
    const size_t objects = m_model.objects.size();
    json result = OrcaWasm::addText(m_model, m_plate_data, args);
    // Text on its own, without a position, goes to the middle of its plate, as a new primitive does.
    if (m_bundle && m_model.objects.size() > objects && !args.value("position", json()).is_array()) {
        op_placeObjects({{"objectIds", json::array({result.at("objectId")})}, {"plateIndex", args.value("plateIndex", 0)}});
        const Slic3r::BoundingBoxf3 box = m_model.objects.back()->bounding_box_exact();
        result["boundingBox"] = {box.min.x(), box.min.y(), box.min.z(), box.max.x(), box.max.y(), box.max.z()};
    }
    return result;
}
json Engine::Impl::op_updateText(const json& args) { return OrcaWasm::updateText(m_model, args); }
json Engine::Impl::op_getText(const json& args) { return OrcaWasm::getText(m_model, args); }
json Engine::Impl::op_getLayerEvents(const json& args) { return OrcaWasm::getLayerEvents(m_model, args); }
json Engine::Impl::op_setLayerEvents(const json& args) { return OrcaWasm::setLayerEvents(m_model, args); }
json Engine::Impl::op_clearLayerEvents(const json& args) { return OrcaWasm::clearLayerEvents(m_model, args); }


void Engine::Impl::place_copies(const std::vector<const Slic3r::ModelInstance*>& copies) {
    if (!m_bundle) return; // No printer is loaded, so there is no plate to search.
    Slic3r::DynamicPrintConfig config = m_bundle->full_config();
    config.apply(m_options_override);
    // Each plate's prime tower, as the app draws it, is in the way too.
    std::vector<Slic3r::BoundingBoxf> towers(std::max<size_t>(1, m_plate_data.size()));
    for (size_t plate = 0; plate < towers.size(); ++plate) {
        const json tower = op_getWipeTowerPreview({{"plateIndex", plate}});
        if (!tower.at("enabled").get<bool>())
            continue;
        const double brim = tower.at("brim").get<double>();
        const double right = tower.at("width").get<double>() + brim, top = tower.at("depth").get<double>() + brim;
        const Slic3r::Vec2d corner(tower.at("x").get<double>(), tower.at("y").get<double>());
        const Eigen::Rotation2Dd rotation(Slic3r::Geometry::deg2rad(tower.at("rotation").get<double>()));
        for (const Slic3r::Vec2d& point : { Slic3r::Vec2d(-brim, -brim), Slic3r::Vec2d(right, -brim),
                                            Slic3r::Vec2d(right, top), Slic3r::Vec2d(-brim, top) })
            towers[plate].merge(Slic3r::Vec2d(corner + rotation * point));
    }
    OrcaEngine::placeCopies(m_model, m_plate_data, config, copies, towers);
}

void Engine::Impl::reset_retained_print() {
    for (auto& slot : m_slots)
        slot.reset();
    m_active_slot = 0;
    // Kept after a cancel or a failed slice: the next one often has the same objects.
    if (m_model.objects.empty())
        Slic3r::SeamPlacer::clear_visibility_cache();
}

namespace {

// Keep coordinate differences and XY cross products within the projection's
// integer range, and all bed coordinates exactly representable as doubles.
constexpr double bed_preflight_coordinate_limit = double(int64_t{1} << 30);

Slic3r::BoundingBox rectangular_bed_bounds(const Slic3r::Points& points)
{
    if (points.size() != 4)
        return {};

    // Four alternating, nonzero horizontal and vertical edges form a rectangle
    // in either winding and from any starting corner.
    int fixed_axis = points[0].x() == points[1].x() ? 0 : 1;
    for (size_t i = 0; i < points.size(); ++i) {
        const auto& a = points[i];
        const auto& b = points[(i + 1) % points.size()];
        if (a(fixed_axis) != b(fixed_axis) || a(1 - fixed_axis) == b(1 - fixed_axis))
            return {};
        fixed_axis = 1 - fixed_axis;
    }
    return Slic3r::BoundingBox(points);
}

bool mesh_strictly_inside_rectangular_bed(const Slic3r::TriangleMesh& mesh,
                                         const Slic3r::Transform3d& transform,
                                         const Slic3r::BoundingBox& bed)
{
    const auto& stats = mesh.stats();
    if (mesh.its.vertices.empty() || mesh.its.indices.empty() ||
        stats.number_of_facets != mesh.its.indices.size() || !std::isfinite(stats.volume) ||
        !stats.min.allFinite() || !stats.max.allFinite() || (stats.min.array() > stats.max.array()).any() ||
        !transform.matrix().allFinite() ||
        transform.matrix().row(3) != Slic3r::Transform3d::Identity().matrix().row(3))
        return false;

    const double determinant = transform.linear().determinant();
    const double scale = scale_(1.);
    if (determinant == 0. || !std::isfinite(determinant) || !(scale > 0.) || !std::isfinite(scale))
        return false;

    // Match transform_mesh_vertices_for_slicing, which scales the XY rows
    // before casting the coefficients to float.
    auto scaled = transform;
    scaled.prescale(Slic3r::Vec3d(scale, scale, 1.));
    constexpr double float_max = std::numeric_limits<float>::max();
    if (!(scaled.matrix().cwiseAbs().array() <= float_max).all())
        return false;
    const Slic3r::Transform3f matrix = scaled.cast<float>();

    for (int axis = 0; axis < 3; ++axis) {
        double lower = matrix.translation()(axis);
        double upper = lower;
        double magnitude = std::abs(lower);
        for (int component = 0; component < 3; ++component) {
            const double coefficient = matrix.linear()(axis, component);
            const double a = coefficient * stats.min(component);
            const double b = coefficient * stats.max(component);
            lower += std::min(a, b);
            upper += std::max(a, b);
            magnitude += std::max(std::abs(a), std::abs(b));
        }

        // The sum of absolute terms bounds float intermediates even under
        // cancellation. Allow for three products and three additions in any
        // order, plus one scaled unit for conversion to integer XY.
        if (magnitude >= float_max / 2.)
            return false;
        const double margin = 8. * std::numeric_limits<float>::epsilon() * magnitude + 1.;
        // Keeping Z between project_mesh's slab planes avoids generating
        // vertices at intersections with those planes.
        const double bed_min = axis < 2 ? double(bed.min(axis)) : -1e10;
        const double bed_max = axis < 2 ? double(bed.max(axis)) : 1e10;
        if (lower - margin <= bed_min || upper + margin >= bed_max)
            return false;
    }
    return true;
}

// Desktop's rule (GLVolumeCollection::check_outside_state): an instance entirely off the plate is left out, one that
// crosses the boundary stops the slice. Parts entirely below the bed take no part, and contact within
// BuildVolume::SceneEpsilon counts as inside. Leaves printable what lies wholly on the plate and returns the names of
// the objects that cross its boundary. The slice and the prime tower preview both go by it.
std::vector<std::string> keep_instances_on_plate(Slic3r::Model& model, const Slic3r::DynamicPrintConfig& config,
                                                 int plate_index, size_t plate_count,
                                                 const std::function<void()>& throw_on_cancel)
{
    // Assignment is deliberately permissive (overlap/nearest plate). Slice
    // eligibility instead requires the complete transformed XY footprint.
    double bed_w, bed_d, bed_h;
    OrcaEngine::getBedDimensions(config, bed_w, bed_d, bed_h);
    const Slic3r::Vec3d origin = plate_index >= 0
        ? OrcaEngine::computePlateOrigin(plate_index, plate_count, bed_w, bed_d)
        : Slic3r::Vec3d(0., 0., 0.);
    Slic3r::Polygon bed;
    const auto& bed_shape = config.opt<Slic3r::ConfigOptionPoints>("printable_area")->values;
    bool may_be_rectangle = bed_shape.size() == 4;
    for (const auto& point : bed_shape) {
        if (may_be_rectangle) {
            const Slic3r::Vec2d scaled = scale_(point);
            may_be_rectangle = (scaled.cwiseAbs().array() < bed_preflight_coordinate_limit).all();
        }
        bed.points.push_back(Slic3r::Point::new_scale(point.x(), point.y()));
    }
    const auto rectangle = may_be_rectangle ? rectangular_bed_bounds(bed.points) : Slic3r::BoundingBox{};

    constexpr double epsilon = Slic3r::BuildVolume::SceneEpsilon;
    const Slic3r::Polygons bed_grown = Slic3r::offset(bed, float(scale_(epsilon)));
    const Slic3r::Polygons bed_shrunk = Slic3r::offset(bed, -float(scale_(epsilon)));
    // No height here: print.validate() reports objects that are too tall.
    const Slic3r::BuildVolume build_volume(bed_shape, 0., {}, {});
    const Slic3r::BoundingBoxf bed_box = Slic3r::get_extents(bed_shape);
    std::vector<std::string> crossing;

    for (size_t oi = 0; oi < model.objects.size(); ++oi) {
        auto* mo = model.objects[oi];
        bool any_printable = false;
        for (size_t ii = 0; ii < mo->instances.size(); ++ii) {
            throw_on_cancel();
            bool inside = false, outside = false;
            for (const auto* volume : mo->volumes) {
                throw_on_cancel();
                if (!volume->is_model_part()) continue;
                Slic3r::Transform3d transform = mo->instances[ii]->get_matrix() * volume->get_matrix();
                transform.translation() -= origin;
                const auto& mesh = volume->mesh();
                // The box of the mesh's box is never smaller than the part, and costs nothing.
                const Slic3r::BoundingBoxf3 reach = mesh.bounding_box().transformed(transform);
                const bool sunk = reach.min.z() < -epsilon;
                if (reach.max.z() < -epsilon ||
                    (sunk && mesh.transformed_bounding_box(transform).max.z() < -epsilon))
                    continue;
                if (reach.max.x() < bed_box.min.x() - epsilon || reach.min.x() > bed_box.max.x() + epsilon ||
                    reach.max.y() < bed_box.min.y() - epsilon || reach.min.y() > bed_box.max.y() + epsilon) {
                    outside = true;
                    continue;
                }
                if (!sunk && rectangle.defined && mesh_strictly_inside_rectangular_bed(mesh, transform, rectangle)) {
                    throw_on_cancel();
                    inside = true;
                    continue;
                }
                // Desktop's vertex test clips at the bed and knows round beds by their circle. It
                // judges free shapes by their convex hull, so those take the polygon test below.
                if (build_volume.type() == Slic3r::BuildVolume_Type::Circle ||
                    (sunk && build_volume.type() == Slic3r::BuildVolume_Type::Rectangle)) {
                    const auto state = build_volume.object_state(mesh.its, transform.cast<float>(), sunk);
                    // With every vertex off the bed a part may still reach across it, like a long bar.
                    if (state != Slic3r::BuildVolume::ObjectState::Outside) {
                        inside  |= state == Slic3r::BuildVolume::ObjectState::Inside || state == Slic3r::BuildVolume::ObjectState::Colliding;
                        outside |= state == Slic3r::BuildVolume::ObjectState::Colliding;
                        continue;
                    }
                }
                Slic3r::Polygons footprint;
                if (sunk) {
                    // Only what stands above the bed is printed.
                    indexed_triangle_set placed = mesh.its, above;
                    its_transform(placed, transform);
                    Slic3r::cut_mesh(placed, float(-epsilon), &above, nullptr, false);
                    footprint = Slic3r::project_mesh(above, Slic3r::Transform3d::Identity(), throw_on_cancel);
                } else {
                    footprint = Slic3r::project_mesh(mesh.its, transform, throw_on_cancel);
                }
                throw_on_cancel();
                if (build_volume.type() == Slic3r::BuildVolume_Type::Circle) {
                    // Every vertex is off the round bed, and an edge or the middle of the part may
                    // still reach over it. The bed polygon lies inside the circle, so test the circle.
                    const Slic3r::Point center = build_volume.circle().center.cast<coord_t>();
                    const double radius = build_volume.circle().radius - scale_(epsilon);
                    bool over = false;
                    int covering = 0; // holes of the footprint run clockwise
                    for (const Slic3r::Polygon& polygon : footprint) {
                        if (polygon.contains(center))
                            covering += polygon.is_counter_clockwise() ? 1 : -1;
                        for (const Slic3r::Line& line : polygon.lines())
                            over |= line.distance_to_squared(center) < radius * radius;
                    }
                    outside = true;
                    inside |= over || covering > 0;
                    continue;
                }
                if (Slic3r::diff(footprint, bed_grown).empty())
                    inside = true;
                else if (Slic3r::intersection(footprint, bed_shrunk).empty())
                    outside = true;
                else
                    inside = outside = true;
                throw_on_cancel();
            }
            const bool wanted = mo->printable && mo->instances[ii]->printable;
            if (wanted && inside && outside && (crossing.empty() || crossing.back() != mo->name))
                crossing.push_back(mo->name);
            mo->instances[ii]->printable = wanted && inside && !outside;
            if (mo->instances[ii]->printable) any_printable = true;
        }
        mo->printable = any_printable;
    }
    return crossing;
}

} // namespace


std::string Engine::Impl::op_slice(int jobId, const json& args) {
    struct SliceCleanupGuard {
        Engine::Impl* impl;
        int saved_curr_plate_index{0};
        std::optional<PrintableFlags> saved_printable;

        ~SliceCleanupGuard() {
            // Both slots can outlive this job, so neither may keep a progress
            // callback bound to this call's jobId.
            for (auto& slot : impl->m_slots)
                slot.print.set_status_callback(nullptr);
            {
                std::lock_guard<std::mutex> progress_lock(impl->m_progress_mutex);
                impl->m_progress_job_id = 0;
                impl->m_progress_percent = 0;
                impl->m_progress_text.clear();
            }
            std::lock_guard<std::mutex> lock(impl->m_cancel_mutex);
            impl->m_current_print = nullptr;
            impl->m_cancel_requested = false;
            if (impl->m_slice_jobs_queued_or_running > 0) {
                impl->m_slice_jobs_queued_or_running--;
            }
            impl->m_model.curr_plate_index = saved_curr_plate_index;
        }
    } slice_cleanup{this};
    slice_cleanup.saved_curr_plate_index = m_model.curr_plate_index;

    if (m_model.objects.empty())
        throw Slic3r::RuntimeError("No model loaded");
    if (!m_bundle)
        throw Slic3r::RuntimeError("Preset bundle not initialized");

    std::string out_path = args.at("outPath").get<std::string>();
    int threads = args.value("threads", 0);
    int plate_index = -1;
    if (args.contains("plateIndex")) {
        const auto& v = args["plateIndex"];
        if (!v.is_number_integer()) {
            throw Slic3r::RuntimeError("Invalid plateIndex: must be an integer");
        }
        if (v.is_number_unsigned()) {
            uint64_t u = v.get<uint64_t>();
            if (u > static_cast<uint64_t>(std::numeric_limits<int>::max())) {
                throw Slic3r::RuntimeError("Invalid plateIndex: out of range");
            }
            plate_index = static_cast<int>(u);
        } else {
            int64_t s = v.get<int64_t>();
            if (s < 0) {
                throw Slic3r::RuntimeError("Invalid plateIndex: must be non-negative");
            }
            if (s > std::numeric_limits<int>::max()) {
                throw Slic3r::RuntimeError("Invalid plateIndex: out of range");
            }
            plate_index = static_cast<int>(s);
        }
    }
    m_model.curr_plate_index = (plate_index >= 0 ? plate_index : 0);

    // Ensure output directory exists
    std::filesystem::path p(out_path);
    if (p.has_parent_path()) {
        std::filesystem::create_directories(p.parent_path());
    }

    const Slic3r::DynamicPrintConfig presets = m_bundle->full_config();
    Slic3r::DynamicPrintConfig config = presets;
    config.apply(m_options_override);
    OrcaWeb::add_missing_extruder_reset(config);
    config.normalize_fdm();

    // Plate handling
    if (plate_index >= 0) {
        double bed_w = 256.0, bed_d = 256.0, bed_h = 256.0;
        OrcaEngine::getBedDimensions(config, bed_w, bed_d, bed_h);

        size_t total_plates = std::max(static_cast<size_t>(plate_index + 1), m_plate_data.size());
        if (total_plates == 0) total_plates = 1;

        while (m_plate_data.size() < total_plates) {
            auto* pd = new Slic3r::PlateData();
            pd->plate_index = static_cast<int>(m_plate_data.size());
            pd->plate_name = "Plate " + std::to_string(pd->plate_index + 1);
            m_plate_data.push_back(pd);
        }

        OrcaEngine::assignInstancesToPlates(m_model, m_plate_data, config);

        if (static_cast<size_t>(plate_index) < m_plate_data.size()) {
            const auto* pd = m_plate_data[plate_index];
            if (pd && !pd->config.empty()) {
                config.apply(pd->config);
            }
        }
    }

    if (auto errors = OrcaWeb::slicing_errors(config, m_options_override, presets, m_project_values); !errors.empty()) {
        std::string msg = "Config validation failed:\n";
        for (const auto &[k, v] : errors)
            msg += "  " + k + ": " + v + "\n";
        throw Slic3r::RuntimeError(msg);
    }

    try {
        slice_cleanup.saved_printable.emplace(m_model);

        // Cooperative cancellation while projecting bed containment: between
        // instances/volumes and inside the slab projection itself.
        auto throw_on_cancel = [this]() {
            std::lock_guard<std::mutex> lock(m_cancel_mutex);
            if (m_cancel_requested)
                throw Slic3r::CanceledException();
        };

        {
            std::lock_guard<std::mutex> lock(m_progress_mutex);
            m_progress_job_id = jobId;
            m_progress_percent = 0;
            m_progress_text = "Checking bed boundaries";
        }

        const std::vector<std::string> crossing =
            keep_instances_on_plate(m_model, config, plate_index, m_plate_data.size(), throw_on_cancel);
        if (!crossing.empty()) {
            std::string message = "Following objects are laid over the boundary of plate or exceeds the height limit:\n";
            for (const auto& name : crossing)
                message += name + "\n";
            message += "Please solve the problem by moving it totally on or off the plate, and confirming that the height is within the build volume.";
            throw Slic3r::RuntimeError(message);
        }
    } catch (const Slic3r::CanceledException&) {
        return json{
            {"ok", false},
            {"canceled", true},
            {"error", "canceled"}
        }.dump();
    }

    {
        std::lock_guard<std::mutex> lock(m_cancel_mutex);
        if (m_cancel_requested) {
            return json{
                {"ok", false},
                {"canceled", true},
                {"error", "canceled"}
            }.dump();
        }
    }

    // Ensure wipe tower position is properly initialized and clamped inside printable area for plate. After the bed
    // check, so that it is sized for the copies that print, as in the preview.
    if (config.opt_bool("enable_prime_tower") && config.opt<Slic3r::ConfigOptionFloats>("nozzle_diameter") && config.opt<Slic3r::ConfigOptionFloats>("filament_diameter")) {
        const size_t plate = plate_index >= 0 ? plate_index : 0;
        // One filament slot can still print a tower, for a smooth timelapse.
        if (config.opt<Slic3r::ConfigOptionFloats>("filament_diameter")->values.size() > 1 ||
            OrcaEngine::plateTowerFootprint(config, m_model, m_plate_data, plate))
            OrcaEngine::updateWipeTowerPosition(config, m_model, m_plate_data, plate);
    }

    Slic3r::Vec3d plate_origin = Slic3r::Vec3d::Zero();
    if (plate_index >= 0) {
        double bed_w = 256.0, bed_d = 256.0, bed_h = 256.0;
        OrcaEngine::getBedDimensions(config, bed_w, bed_d, bed_h);
        size_t total_plates = std::max(static_cast<size_t>(plate_index + 1), m_plate_data.size());
        if (total_plates == 0) total_plates = 1;
        plate_origin = OrcaEngine::computePlateOrigin(plate_index, total_plates, bed_w, bed_d);
    }

    const bool is_bbl = m_bundle ? m_bundle->is_bbl_vendor() : false;
    const bool has_calib = m_calib_params.mode != Slic3r::CalibMode::Calib_None || m_model.calib_pa_pattern != nullptr;

    if (has_calib || (active_slot().occupied && active_slot().is_bbl != is_bbl)) {
        reset_retained_print();
    } else if (active_slot().occupied && !active_slot().matches(plate_index, plate_origin, is_bbl)) {
        if (!inactive_slot().occupied || inactive_slot().matches(plate_index, plate_origin, is_bbl)) {
            // The other plate may overwrite this file while its Print is retained.
            active_slot().clear_export();
            m_active_slot = 1 - m_active_slot;
        } else {
            reset_retained_print();
        }
    }

    RetainedSlot& slot = active_slot();
    slot.occupied = true;
    Slic3r::Print& print = slot.print;
    slot.plate_index = plate_index;
    slot.plate_origin = plate_origin;
    slot.is_bbl = is_bbl;

    for (Slic3r::ModelObject *mo : m_model.objects) {
        if (!mo->printable) continue;
        print.auto_assign_extruders(mo);
    }
    print.is_BBL_printer() = is_bbl;
    print.set_plate_index(plate_index >= 0 ? plate_index : 0);
    print.set_plate_origin(plate_origin);
    // A calibration is printed by its own objects. A plate without them prints as usual; the
    // boundary check above leaves only this plate's objects printable.
    const bool calibrating = std::any_of(m_model.objects.begin(), m_model.objects.end(), [this](const Slic3r::ModelObject* object) {
        return object->printable && is_calibration_object(*object);
    });
    print.set_calib_params(calibrating ? m_calib_params : Slic3r::Calib_Params());


    print.set_status_callback([this, jobId](const Slic3r::PrintBase::SlicingStatus& status) {
        std::lock_guard<std::mutex> lock(m_progress_mutex);
        m_progress_job_id = jobId;
        m_progress_percent = status.percent;
        m_progress_text = status.text;
    });
    print.restart();

    {
        std::lock_guard<std::mutex> lock(m_cancel_mutex);
        if (m_cancel_requested) {
            return json{
                {"ok", false},
                {"canceled", true},
                {"error", "canceled"}
            }.dump();
        }
        m_current_print = &print;
    }

    // As desktop, the print gets a filament column per variant and picks each slot's own. With the
    // one column per slot of full_config(), every slot would print with the first slot's filament.
    OrcaWeb::set_filament_columns(config, config, m_bundle->full_config(), m_bundle->full_config(false));
    const auto apply_status = print.apply(m_model, config);
    if ((static_cast<unsigned int>(apply_status) & Slic3r::PrintBase::APPLY_STATUS_INVALIDATED) != 0 || !print.finished()) {
        slot.clear_export();
    }

    if (print.empty()) {
        reset_retained_print();
        throw Slic3r::SlicingError("The print is empty. The model is not printable with current print settings.");
    }

    if (auto err = print.validate(); !err.string.empty()) {
        reset_retained_print();
        throw Slic3r::RuntimeError("Print validation failed: " + err.string);
    }

    json warnings_json = json::array();

    if (print.finished() &&
        (static_cast<unsigned int>(apply_status) & Slic3r::PrintBase::APPLY_STATUS_INVALIDATED) == 0 &&
        !has_calib &&
        !slot.export_path.empty() &&
        slot.export_path == out_path) {
        std::error_code ec;
        if (std::filesystem::exists(out_path, ec) &&
            !ec &&
            std::filesystem::file_size(out_path, ec) == slot.export_size_bytes &&
            !ec) {
            {
                std::lock_guard<std::mutex> lock(m_cancel_mutex);
                if (m_cancel_requested || print.canceled()) {
                    return json{
                        {"ok", false},
                        {"canceled", true},
                        {"error", "canceled"}
                    }.dump();
                }
            }
            {
                std::lock_guard<std::mutex> lock(m_progress_mutex);
                m_progress_job_id = jobId;
                m_progress_percent = 100;
                m_progress_text = "Exporting G-code";
            }
            for (const auto& w : slot.export_warnings)
                warnings_json.push_back(w);

            const auto& stats = print.print_statistics();
            return json{
                {"ok", true},
                {"result", {
                    {"gcodePath", slot.export_path},
                    {"gcodeBytes", slot.export_size_bytes},
                    {"layers", slot.export_layers},
                    {"printTimeS", slot.export_time_s},
                    {"filamentMm", stats.total_used_filament},
                    {"filamentG", stats.total_weight},
                    {"warnings", warnings_json},
                    {"toolpathOutside", slot.toolpath_outside}
                }}
            }.dump();
        }
    }

    auto do_slice_body = [&]() -> std::string {
        try {
            print.process();

            {
                std::lock_guard<std::mutex> lock(m_cancel_mutex);
                if (m_cancel_requested || print.canceled())
                    throw Slic3r::CanceledException();
            }
            if (print.is_step_done(Slic3r::psGCodeExport))
                print.invalidate_gcode_export_from_worker();

            Slic3r::GCodeProcessorResult proc_result;
            // The browser preview reparses the exported file; retain estimates without preview interpolation.
            std::string final_gcode = print.export_gcode(out_path, &proc_result, nullptr, false);
            std::string final_path = final_gcode.empty() ? out_path : final_gcode;
            uintmax_t gcode_size = std::filesystem::file_size(final_path);

            // The layers of the exported file: objects printed one after another add up, and support layers at an
            // object's heights add none.
            const size_t layer_count = proc_result.moves.empty() ? 0 : proc_result.moves.back().layer_id + 1;

            double print_time = proc_result.print_statistics.modes[static_cast<size_t>(Slic3r::PrintEstimatedStatistics::ETimeMode::Normal)].time;
            const auto& stats = print.print_statistics();

            json export_warnings_json = json::array();
            for (const auto& w : proc_result.warnings)
                export_warnings_json.push_back(w.msg);

            // Desktop checks the generated paths and objects against each other in its preview
            // (GCodeViewer::load_as_gcode, GLCanvas3D::_set_warning_notification). A belt
            // printer's moves are in machine coordinates, which the bed test does not apply to.
            bool toolpath_outside = false;
            if (!print.config().belt_printer.value) {
                // The moves are in plate grid coordinates. Height is left to print.validate().
                std::vector<Slic3r::Vec2d> area = print.config().printable_area.values;
                for (auto& point : area)
                    point += print.get_plate_origin().head<2>();
                const Slic3r::BuildVolume bed_volume(area, 0., {}, {});
                toolpath_outside = !bed_volume.all_paths_inside(proc_result, Slic3r::BoundingBoxf3());
            }
            if (toolpath_outside)
                export_warnings_json.push_back("A G-code path goes beyond plate boundaries.");
            if (const auto& conflict = proc_result.conflict_result) {
                std::set<int64_t> layers_up_to; // the layer number desktop's preview shows
                const auto count = [&](double z) {
                    if (z <= conflict->_height + EPSILON) layers_up_to.insert(std::llround(z * 1000));
                };
                for (const auto* object : print.objects()) {
                    for (const auto* layer : object->layers()) count(layer->print_z);
                    for (const auto* layer : object->support_layers()) count(layer->print_z);
                }
                export_warnings_json.push_back((boost::format(
                    "Conflicts of G-code paths have been found at layer %d, Z = %.2lfmm. Please separate the conflicted objects farther (%s <-> %s).") %
                    layers_up_to.size() % conflict->_height % conflict->_objName1 % conflict->_objName2).str());
            }
            for (const auto& w : export_warnings_json)
                warnings_json.push_back(w);

            if (!has_calib) {
                slot.export_path = final_path;
                slot.export_size_bytes = gcode_size;
                slot.export_time_s = print_time;
                slot.export_layers = layer_count;
                slot.export_warnings = export_warnings_json;
                slot.toolpath_outside = toolpath_outside;
            } else {
                reset_retained_print();
            }

            {
                std::lock_guard<std::mutex> lock(m_cancel_mutex);
                m_current_print = nullptr;
            }
            {
                std::lock_guard<std::mutex> lock(m_progress_mutex);
                m_progress_job_id = 0;
                m_progress_percent = 0;
                m_progress_text.clear();
            }

            return json{
                {"ok", true},
                {"result", {
                    {"gcodePath", final_path},
                    {"gcodeBytes", gcode_size},
                    {"layers", layer_count},
                    {"printTimeS", print_time},
                    {"filamentMm", stats.total_used_filament},
                    {"filamentG", stats.total_weight},
                    {"warnings", warnings_json},
                    {"toolpathOutside", toolpath_outside}
                }}
            }.dump();
        } catch (const Slic3r::CanceledException&) {
            reset_retained_print();
            {
                std::lock_guard<std::mutex> lock(m_cancel_mutex);
                m_current_print = nullptr;
            }
            {
                std::lock_guard<std::mutex> lock(m_progress_mutex);
                m_progress_job_id = 0;
                m_progress_percent = 0;
                m_progress_text.clear();
            }
            return json{
                {"ok", false},
                {"canceled", true},
                {"error", "canceled"}
            }.dump();
        } catch (const std::exception& error) {
            // SlicingErrors says only "Errors". The print names each object with its error, while it is still there.
            const auto* errors = dynamic_cast<const Slic3r::SlicingErrors*>(&error);
            const std::string named = errors ? print.slicing_errors_message(*errors) : std::string();
            reset_retained_print();
            {
                std::lock_guard<std::mutex> lock(m_cancel_mutex);
                m_current_print = nullptr;
            }
            {
                std::lock_guard<std::mutex> lock(m_progress_mutex);
                m_progress_job_id = 0;
                m_progress_percent = 0;
                m_progress_text.clear();
            }
            if (errors)
                throw Slic3r::RuntimeError(named);
            throw;
        } catch (...) {
            reset_retained_print();
            {
                std::lock_guard<std::mutex> lock(m_cancel_mutex);
                m_current_print = nullptr;
            }
            {
                std::lock_guard<std::mutex> lock(m_progress_mutex);
                m_progress_job_id = 0;
                m_progress_percent = 0;
                m_progress_text.clear();
            }
            throw;
        }
    };

    // Never outside an arena: the default one has every core, see allow_threads().
    if (threads <= 0)
        threads = automatic_threads();
    allow_threads(threads);
    tbb::task_arena arena(threads);
    return arena.execute(do_slice_body);
}

Engine::Engine() : m_impl(std::make_unique<Impl>()) {}
Engine::~Engine() = default;

int Engine::submit(const std::string& op, const std::string& argsJson) {
    return m_impl->submit(op, argsJson);
}

std::string Engine::poll(int jobId) {
    return m_impl->poll(jobId);
}

std::string Engine::progress() {
    return m_impl->progress();
}

void Engine::cancel() {
    m_impl->cancel();
}

json Engine::Impl::op_setupCalibration(const json& args) {
    if (!m_bundle)
        throw Slic3r::RuntimeError("Preset bundle not initialized");
    forget_calibration();
    reset_retained_print();
    json res;
    try {
        res = OrcaWasm::setupCalibration(m_model, m_options_override, *m_bundle, m_calib_params, args, m_resources_dir);
    } catch (...) {
        forget_calibration();
        throw;
    }
    // The model is another one now, so what the seam cache holds is for objects that are gone.
    Slic3r::SeamPlacer::clear_visibility_cache();
    for (auto* object : m_model.objects)
        object->calib_session = m_calib_session;
    return res;
}

void Engine::Impl::forget_calibration() {
    m_calib_params = Slic3r::Calib_Params();
    // Objects and clipboard copies of the old calibration stop counting.
    ++m_calib_session;
}

// Deleting the calibration's objects ends it, by whatever operation they went. One cut or copied to
// the clipboard still holds it, so that pasting brings it back.
void Engine::Impl::drop_orphaned_calibration() {
    const bool on_clipboard = std::any_of(m_clipboard.objects.begin(), m_clipboard.objects.end(),
        [this](const Slic3r::ModelObject* object) { return is_calibration_object(*object); });
    if (m_calib_params.mode != Slic3r::CalibMode::Calib_None && !has_calibration_objects() && !on_clipboard) {
        forget_calibration();
        reset_retained_print();
    }
}

void Engine::Impl::follow_calibration(const std::map<size_t, std::pair<unsigned, std::string>>& marks_before) {
    std::set<size_t> ids;
    for (const auto* object : m_model.objects)
        ids.insert(object->id().id);
    // What the replaced objects carried. Every new piece belongs to the calibration, one prints the pattern.
    bool calibrated = false;
    std::string pattern;
    for (const auto& [id, marks] : marks_before)
        if (!ids.count(id)) {
            calibrated = calibrated || marks.first == m_calib_session;
            if (!marks.second.empty())
                pattern = marks.second;
        }
    bool placed = false;
    for (auto* object : m_model.objects) {
        if (marks_before.count(object->id().id))
            continue;
        if (calibrated)
            object->calib_session = m_calib_session;
        if (!pattern.empty()) {
            object->pa_pattern = placed ? std::string() : pattern;
            placed = true;
        }
    }
}

bool Engine::Impl::place_pattern_blocks() {
    if (!m_bundle)
        return false;
    std::set<std::string> owned;
    bool handles = false;
    for (const auto* object : m_model.objects)
        if (!object->pa_pattern.empty()) {
            handles = true;
            for (const auto& block : read_pattern_mark(object->pa_pattern))
                owned.insert(block.second);
        }
    bool stored = false;
    for (const auto& [plate, info] : m_model.plates_custom_gcodes)
        for (const auto& item : info.gcodes)
            stored = stored || item.extra.find(PATTERN_END) != std::string::npos;
    if (!handles)
        m_model.calib_pa_pattern.reset();
    if (!handles && !stored)
        return false;

    Slic3r::DynamicPrintConfig config = m_bundle->full_config();
    config.apply(m_options_override);
    OrcaEngine::listPlates(m_model, m_plate_data, config);
    double width, depth, height;
    OrcaEngine::getBedDimensions(config, width, depth, height);

    bool orphaned = false;
    int count = static_cast<int>(m_plate_data.size());
    if (!m_model.plates_custom_gcodes.empty())
        count = std::max(count, m_model.plates_custom_gcodes.rbegin()->first + 1);
    for (int plate = 0; plate < count; ++plate) {
        // The blocks of the handles printing on this plate, per layer.
        std::map<double, std::string> layers;
        if (plate < static_cast<int>(m_plate_data.size()))
            for (const auto& [index, instance] : m_plate_data[plate]->objects_and_instances) {
                Slic3r::ModelObject* object = m_model.objects[index];
                if (object->pa_pattern.empty() || !object->printable || !object->instances[instance]->printable)
                    continue;
                if (m_calib_params.mode == Slic3r::CalibMode::Calib_PA_Pattern && is_calibration_object(*object)) {
                    // Where the handle stands now, as desktop makes it before slicing.
                    Slic3r::Model alone;
                    Slic3r::ModelObject* handle = alone.add_object(*object);
                    for (size_t i = handle->instances.size(); i-- > 0;)
                        if (static_cast<int>(i) != instance)
                            handle->delete_instance(i);
                    object->pa_pattern = OrcaWasm::pa_pattern_blocks(*handle, config, m_bundle->is_bbl_vendor(), m_calib_params,
                        OrcaEngine::computePlateOrigin(plate, m_plate_data.size(), width, depth));
                }
                for (const auto& [z, gcode] : read_pattern_mark(object->pa_pattern))
                    if (layers[z].find(gcode) == std::string::npos)
                        layers[z] += gcode;
            }

        const auto found = m_model.plates_custom_gcodes.find(plate);
        std::vector<Slic3r::CustomGCode::Item> items;
        bool changed = !layers.empty();
        if (found != m_model.plates_custom_gcodes.end())
            for (Slic3r::CustomGCode::Item item : found->second.gcodes) {
                if (item.type == Slic3r::CustomGCode::Custom) {
                    const auto [rest, blocks] = split_pattern_blocks(item.extra);
                    if (!blocks.empty()) {
                        changed = true;
                        for (const auto& block : blocks)
                            orphaned = orphaned || !owned.count(block);
                        if (rest.empty())
                            continue;
                        item.extra = rest;
                    }
                }
                items.push_back(std::move(item));
            }
        if (!changed)
            continue;
        for (const auto& [z, blocks] : layers) {
            // A layer takes one custom G-code, so the user's own at this height shares it.
            auto at = std::find_if(items.begin(), items.end(), [z = z](const Slic3r::CustomGCode::Item& item) {
                return item.type == Slic3r::CustomGCode::Custom && std::abs(item.print_z - z) < EPSILON;
            });
            if (at != items.end())
                at->extra = blocks + at->extra;
            else
                // The extruder only informs, but setLayerEvents takes these back.
                items.push_back({z, Slic3r::CustomGCode::Custom, 1, "", blocks});
        }
        std::stable_sort(items.begin(), items.end());
        Slic3r::CustomGCode::Info& info = m_model.plates_custom_gcodes[plate];
        if (info.mode == Slic3r::CustomGCode::Undef)
            info.mode = Slic3r::CustomGCode::SingleExtruder;
        info.gcodes = std::move(items);
    }
    return orphaned;
}

json Engine::Impl::op_getCalibration(const json&) {
    // Also while only the clipboard holds it, so that the app puts its settings back.
    if (!has_calibration_objects())
        return nullptr;
    json state = OrcaWasm::calib_params_to_json(m_calib_params);
    // By position: the ids change when the project is opened again, the order does not.
    state["objects"] = json::array();
    for (size_t i = 0; i < m_model.objects.size(); ++i)
        if (is_calibration_object(*m_model.objects[i]))
            state["objects"].push_back(i);
    state["events"] = json::array();
    for (const auto& [plate, info] : m_model.plates_custom_gcodes)
        for (const auto& item : info.gcodes)
            if (item.type == Slic3r::CustomGCode::Custom && !split_pattern_blocks(item.extra).second.empty())
                state["events"].push_back({{"printZ", item.print_z}, {"gcode", item.extra}});
    return state;
}

json Engine::Impl::op_setCalibration(const json& args) {
    const json& state = args.at("calibration");
    Slic3r::Calib_Params params;
    std::vector<Slic3r::ModelObject*> objects;
    if (!state.is_null()) {
        params = OrcaWasm::read_calib_params(state);
        if (params.mode < Slic3r::CalibMode::Calib_None || params.mode > Slic3r::CalibMode::Calib_Cornering)
            throw Slic3r::RuntimeError("Invalid calibration mode");
        for (const auto& index : state.at("objects")) {
            const size_t i = index.get<size_t>();
            if (i >= m_model.objects.size())
                throw Slic3r::RuntimeError("Calibration object not found");
            objects.push_back(m_model.objects[i]);
        }
    }
    forget_calibration();
    m_calib_params = params;
    for (auto* object : objects)
        object->calib_session = m_calib_session;
    reset_retained_print();
    return json::object();
}

json Engine::Impl::op_autoOrient(const json& args) { return OrcaWasm::autoOrient(m_model, args); }
json Engine::Impl::op_getPlanarFacets(const json& args) { return OrcaWasm::getPlanarFacets(m_model, args); }
json Engine::Impl::op_placeOnFace(const json& args) { return OrcaWasm::placeOnFace(m_model, args); }
json Engine::Impl::op_splitObject(const json& args) { return OrcaWasm::splitObject(m_model, args); }
json Engine::Impl::op_splitVolume(const json& args) { return OrcaWasm::splitVolume(m_model, args); }
json Engine::Impl::op_simplifyVolume(const json& args) { return OrcaWasm::simplifyVolume(m_model, args); }
json Engine::Impl::op_meshBoolean(const json& args) { return OrcaWasm::meshBoolean(m_model, args); }
json Engine::Impl::op_addSvg(const json& args) { return OrcaWasm::addSvg(m_model, args); }
json Engine::Impl::op_updateSvg(const json& args) { return OrcaWasm::updateSvg(m_model, args); }
json Engine::Impl::op_getSvg(const json& args) { return OrcaWasm::getSvg(m_model, args); }
json Engine::Impl::op_getBrimEars(const json& args) { return OrcaWasm::getBrimEars(m_model, args); }
json Engine::Impl::op_setBrimEars(const json& args) { return OrcaWasm::setBrimEars(m_model, args); }
json Engine::Impl::op_clearBrimEars(const json& args) { return OrcaWasm::clearBrimEars(m_model, args); }


json Engine::Impl::op_getOption(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
    const std::string key = args.at("key").get<std::string>();
    if (!Slic3r::print_config_def.has(key)) throw Slic3r::RuntimeError("Unknown option key");

    if (args.contains("filamentIndex") && !args.at("filamentIndex").is_null()) {
        if (!args.at("filamentIndex").is_number_integer() || args.at("filamentIndex").get<int64_t>() < 0) {
            throw Slic3r::RuntimeError("Invalid filament index");
        }
    }
    if (args.contains("layoutIndex") && !args.at("layoutIndex").is_null()) {
        if (!args.at("layoutIndex").is_number_integer() || args.at("layoutIndex").get<int64_t>() < 0) {
            throw Slic3r::RuntimeError("Invalid layout index");
        }
    }

    const Slic3r::DynamicPrintConfig base_config = m_bundle->full_config();
    const auto* colours_bundle = base_config.option<Slic3r::ConfigOptionStrings>("filament_colour");
    const size_t total_slots = colours_bundle ? colours_bundle->values.size() : (m_selected_filaments.empty() ? 1 : m_selected_filaments.size());

    const bool project_slot = args.contains("filamentIndex") && !args.at("filamentIndex").is_null();
    const size_t slot = project_slot ? args.at("filamentIndex").get<size_t>() : 0;
    const bool has_layout = args.contains("layoutIndex") && !args.at("layoutIndex").is_null();
    const size_t layout_idx = has_layout ? args.at("layoutIndex").get<size_t>() : 0;

    if (project_slot && slot >= total_slots) {
        throw Slic3r::RuntimeError("Invalid filament index");
    }

    if (project_slot && key != "filament_colour") {
        const auto& filament_keys = Slic3r::Preset::filament_options();
        if (std::find(filament_keys.begin(), filament_keys.end(), key) == filament_keys.end()) {
            throw Slic3r::RuntimeError("Not a filament key");
        }
    }

    // Baseline or current option resolution
    std::unique_ptr<Slic3r::ConfigOption> source_holder;
    const Slic3r::ConfigOption* source = nullptr;

    if (args.contains("serializedValue") && !args.at("serializedValue").is_null()) {
        json errors = json::array();
        const auto normalized = normalize_options(json{{key, args.at("serializedValue")}}, errors);
        if (has_fatal_errors(errors)) throw Slic3r::RuntimeError("Invalid serialized option value");
        if (const auto* option = normalized.option(key)) {
            source_holder.reset(option->clone());
            source = source_holder.get();
        }
    } else {
        const bool baseline = args.value("baseline", false);
        Slic3r::DynamicPrintConfig config = m_bundle->full_config();
        if (!baseline) {
            config.apply(m_options_override);
        }
        const auto* opt = config.option(key);
        if (opt) {
            source_holder.reset(opt->clone());
            source = source_holder.get();
        }
    }

    if (!source) return json{{"value", ""}};

    if (has_layout && !project_slot) {
        Slic3r::DynamicPrintConfig current = base_config;
        current.apply(m_options_override);
        OrcaWeb::spread_variants(*source_holder, key, current);
    }

    const auto* vector = dynamic_cast<const Slic3r::ConfigOptionVectorBase*>(source);

    if (!vector) {
        if (project_slot && slot >= total_slots) throw Slic3r::RuntimeError("Invalid filament index");
        if (has_layout && layout_idx > 0) throw Slic3r::RuntimeError("Invalid layout index");
        if (const auto* text = dynamic_cast<const Slic3r::ConfigOptionString*>(source))
            return json{{"value", text->value}};
        return json{{"value", source->serialize()}};
    }


    const size_t stride = (vector->size() >= total_slots && vector->size() % total_slots == 0) ? (vector->size() / total_slots) : vector->size();
    if (has_layout) {
        if (project_slot && layout_idx >= stride) throw Slic3r::RuntimeError("Invalid layout index");
        if (!project_slot && layout_idx >= vector->size()) throw Slic3r::RuntimeError("Invalid layout index");
    }

    std::unique_ptr<Slic3r::ConfigOption> value(source->clone());

    if (project_slot) {
        const size_t start = (vector->size() >= total_slots && vector->size() % total_slots == 0) ? slot * stride : 0;
        static_cast<Slic3r::ConfigOptionVectorBase*>(value.get())->set(source, start, stride);
    }

    if (has_layout) {
        auto* val_vec = dynamic_cast<Slic3r::ConfigOptionVectorBase*>(value.get());
        if (val_vec && layout_idx < val_vec->size()) {
            std::unique_ptr<Slic3r::ConfigOption> single(val_vec->clone());
            static_cast<Slic3r::ConfigOptionVectorBase*>(single.get())->set(val_vec, layout_idx, 1);
            if (auto* strvec = dynamic_cast<Slic3r::ConfigOptionStrings*>(single.get())) {
                if (!strvec->values.empty()) return json{{"value", strvec->values[0]}};
            }
            return json{{"value", single->serialize()}};
        } else {
            return json{{"value", ""}};
        }
    }

    if (auto* strvec = dynamic_cast<Slic3r::ConfigOptionStrings*>(value.get())) {
        if (strvec->values.size() == 1) return json{{"value", strvec->values[0]}};
        if (strvec->values.empty()) return json{{"value", ""}};
    }

    return json{{"value", value->serialize()}};
}

json Engine::Impl::op_setOption(const json& args) {
    if (!m_bundle) throw Slic3r::RuntimeError("Preset bundle not initialized");
    const std::string key = args.at("key").get<std::string>();
    if (!Slic3r::print_config_def.has(key)) throw Slic3r::RuntimeError("Unknown option key");

    if (args.contains("filamentIndex") && !args.at("filamentIndex").is_null()) {
        if (!args.at("filamentIndex").is_number_integer() || args.at("filamentIndex").get<int64_t>() < 0) {
            throw Slic3r::RuntimeError("Invalid filament index");
        }
    }
    if (args.contains("layoutIndex") && !args.at("layoutIndex").is_null()) {
        if (!args.at("layoutIndex").is_number_integer() || args.at("layoutIndex").get<int64_t>() < 0) {
            throw Slic3r::RuntimeError("Invalid layout index");
        }
    }

    const Slic3r::DynamicPrintConfig base_config = m_bundle->full_config();
    const auto* colours_bundle = base_config.option<Slic3r::ConfigOptionStrings>("filament_colour");
    const size_t total_slots = colours_bundle ? colours_bundle->values.size() : (m_selected_filaments.empty() ? 1 : m_selected_filaments.size());

    const bool project_slot = args.contains("filamentIndex") && !args.at("filamentIndex").is_null();
    const size_t slot = project_slot ? args.at("filamentIndex").get<size_t>() : 0;
    const bool has_layout = args.contains("layoutIndex") && !args.at("layoutIndex").is_null();
    const size_t layout_idx = has_layout ? args.at("layoutIndex").get<size_t>() : 0;

    if (project_slot && slot >= total_slots) {
        throw Slic3r::RuntimeError("Invalid filament index");
    }

    if (project_slot && key != "filament_colour") {
        const auto& filament_keys = Slic3r::Preset::filament_options();
        if (std::find(filament_keys.begin(), filament_keys.end(), key) == filament_keys.end()) {
            throw Slic3r::RuntimeError("Not a filament key");
        }
    }

    std::string sval;
    auto& val = args.at("value");
    if (val.is_string()) sval = val.get<std::string>();
    else if (val.is_number_float()) sval = Slic3r::float_to_string_decimal_point(val.get<double>());
    else if (val.is_number()) sval = val.dump();
    else if (val.is_boolean()) sval = val.get<bool>() ? "1" : "0";
    else if (val.is_null()) sval = "";

    Slic3r::DynamicPrintConfig config = m_bundle->full_config();
    config.apply(m_options_override);

    const auto* source = config.option(key);
    if (!source) throw Slic3r::RuntimeError("Option not found in config");
    std::unique_ptr<Slic3r::ConfigOption> spread;
    if (has_layout && !project_slot) {
        spread.reset(source->clone());
        OrcaWeb::spread_variants(*spread, key, config);
        source = spread.get();
    }
    const bool has_no_cell = !project_slot && !has_layout;
    if (!valid_numeric_option(*source, sval) || (has_no_cell && !fits_variants(key, sval, config)))
        return json{{"success", false}, {"error", "Invalid numeric option value"}};

    const auto* vector = dynamic_cast<const Slic3r::ConfigOptionVectorBase*>(source);

    if (!vector) {
        if (project_slot && slot >= total_slots) throw Slic3r::RuntimeError("Invalid filament index");
        if (has_layout && layout_idx > 0) throw Slic3r::RuntimeError("Invalid layout index");
        if (dynamic_cast<const Slic3r::ConfigOptionString*>(source)) {
            // UI text is literal; serialized profile strings still use setOptions.
            m_options_override.set_key_value(key, new Slic3r::ConfigOptionString(sval));
            return json{{"success", true}};
        }
        try {
            m_options_override.set_deserialize_strict(key, sval);
            return json{{"success", true}};
        } catch (const std::exception& e) {
            return json{{"success", false}, {"error", e.what()}};
        }
    }

    if (!project_slot && !has_layout) {
        try {
            m_options_override.set_deserialize_strict(key, sval);
            return json{{"success", true}};
        } catch (const std::exception& e) {
            return json{{"success", false}, {"error", e.what()}};
        }
    }


    const size_t stride = (vector->size() >= total_slots && vector->size() % total_slots == 0) ? (vector->size() / total_slots) : vector->size();
    if (has_layout) {
        if (project_slot && layout_idx >= stride) throw Slic3r::RuntimeError("Invalid layout index");
        if (!project_slot && layout_idx >= vector->size()) throw Slic3r::RuntimeError("Invalid layout index");
    }

    std::unique_ptr<Slic3r::ConfigOption> new_full(source->clone());
    auto* new_full_vec = static_cast<Slic3r::ConfigOptionVectorBase*>(new_full.get());
    const size_t start = (project_slot && vector->size() >= total_slots && vector->size() % total_slots == 0) ? slot * stride : 0;

    std::unique_ptr<Slic3r::ConfigOption> temp_val(source->clone());
    bool parsed = true;
    try {
        if (auto* str_temp = dynamic_cast<Slic3r::ConfigOptionStrings*>(temp_val.get())) {
            if (has_layout || (project_slot && stride == 1)) {
                str_temp->values.clear();
                str_temp->values.push_back(sval);
            } else {
                parsed = temp_val->deserialize(sval);
            }
        } else if (has_layout || (project_slot && stride == 1)) {
            // Deserialize scalar cell value into a temporary vector of size 1
            std::unique_ptr<Slic3r::ConfigOption> single_cell(source->clone());
            auto* single_vec = static_cast<Slic3r::ConfigOptionVectorBase*>(single_cell.get());
            if (single_vec->size() > 0) {
                single_vec->set(source, 0, 1);
            }
            parsed = single_cell->deserialize(sval);
            if (parsed) {
                temp_val = std::move(single_cell);
            }
        } else {
            parsed = temp_val->deserialize(sval);
        }
    } catch (const std::exception& e) {
        return json{{"success", false}, {"error", e.what()}};
    } catch (...) {
        return json{{"success", false}, {"error", "Failed to deserialize option " + key + ": invalid value"}};
    }

    if (!parsed) {
        return json{{"success", false}, {"error", "Failed to deserialize option " + key + ": invalid value"}};
    }

    auto* temp_vec = dynamic_cast<const Slic3r::ConfigOptionVectorBase*>(temp_val.get());
    if ((has_layout || (project_slot && stride == 1)) && temp_vec && temp_vec->size() != 1)
        return json{{"success", false}, {"error", "Expected one option value"}};

    if (has_layout) {
        if (start + layout_idx < new_full_vec->size()) {
            new_full_vec->set_at(temp_val.get(), start + layout_idx, 0);
        }
    } else if (project_slot) {
        if (temp_vec) {
            if (stride == 1 && temp_vec->size() == 1) {
                new_full_vec->set_at(temp_val.get(), start, 0);
            } else {
                for (size_t i = 0; i < stride && i < temp_vec->size(); ++i) {
                    if (start + i < new_full_vec->size()) {
                        new_full_vec->set_at(temp_val.get(), start + i, i);
                    }
                }
            }
        }
    }

    const auto* base_opt = base_config.option(key);
    if (base_opt && new_full->operator==(*base_opt)) {
        m_options_override.erase(key);
    } else {
        m_options_override.set_key_value(key, new_full->clone());
    }
    return json{{"success", true}};
}
