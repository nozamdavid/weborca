#pragma once

#include "libslic3r/Config.hpp"
#include "libslic3r/PrintConfig.hpp"
#include <map>
#include <string>
#include <vector>

namespace OrcaWeb {

/// Represents the UI state of a configuration field/option.
/// toggle_field in desktop sets enabled (disabled vs enabled).
/// toggle_line in desktop sets visible (hidden vs shown).
struct FieldState {
    bool enabled = true;
    bool visible = true;
    std::string label = "";
};

/// Represents a proposed or automatic fix to a configuration key.
/// Reason contains the explanation or desktop dialog question and answer.
struct Fix {
    std::string key;
    std::string value;
    std::string reason;
};

/// Aggregated result of evaluating configuration rules.
struct RuleResult {
    std::map<std::string, FieldState> fields;
    std::vector<Fix> fixes;
    std::vector<std::string> messages;
};

/// Context parameters replacing desktop GUI-only state (wxGetApp(), preset bundle, plater, app_config).
struct RuleContext {
    // Printer hardware/model capabilities
    bool is_bbl_printer = false;
    bool support_wrapping_detection = false;
    bool support_chamber_temp_control = false;
    bool machine_supports_junction_deviation = false;
    bool single_extruder_multi_material = false;
    bool supports_wipe_tower_2 = false;
    bool purge_in_prime_tower = false;
    bool support_parallel_printheads = false;
    bool support_multi_bed_types = false;
    std::string printer_model = "";

    // Extruders & filaments
    int filament_cnt = 1;
    int extruders_count = 1;
    int curr_bed_type = -1; // BedType enum or -1 if unspecified
    std::vector<bool> is_mixed_filament;

    // Layer height limits (from printer extruder profile)
    double min_layer_height = 0.0;
    double max_layer_height = 0.0;

    // Evaluation scope
    int variant_index = 0; // Extruder/variant index (0..n)
    bool is_global_config = true;
    bool is_plate_config = false;

    // Project / model state
    bool has_variable_layer_height = false;
    bool no_warn_mixed_sublayer_variable_layer = false;
};

// True when every cell of a numeric, percent or boolean value parses completely.
bool valid_numeric_option(const Slic3r::ConfigOption& option, const std::string& value);

// False for a per-extruder process value with more cells than the printer has variants, so a
// decimal comma is not stored as a second value. `config` is the printer's current config.
bool fits_variants(const std::string& key, const std::string& value, const Slic3r::DynamicPrintConfig& config);

// A setting stored once stands for every variant. Writes it out, so that one of them can be read
// or changed.
void spread_variants(Slic3r::ConfigOption& option, const std::string& key, const Slic3r::DynamicPrintConfig& config);

// The web edits one value per filament slot. The print and a project file take a value per filament
// variant and `filament_self_index`, as desktop hands them over. `columns` is that form of the
// selected presets (full_config(false)), `presets` their form with one value per slot (full_config()),
// and `edited` the latter with the web's changes. Writes the variant settings into `config`. A change
// goes into the columns that had the slot's preset value, so a variant with its own value keeps it.
void set_filament_columns(Slic3r::DynamicPrintConfig& config, const Slic3r::DynamicPrintConfig& edited,
                          const Slic3r::DynamicPrintConfig& presets, const Slic3r::DynamicPrintConfig& columns);

// The errors of `config.validate()` that keep it from being sliced. The desktop slices with values that
// no field accepts (it only warns on opening a project, Plater.cpp:9466), and presets ship some. Such an
// error counts only when it was caused here (`edited`), so that neither the selected `presets` nor the
// opened `project` have it. What no print can be made with, and the spiral vase rules, always count.
std::map<std::string, std::string> slicing_errors(Slic3r::DynamicPrintConfig& config,
                                                  const Slic3r::DynamicPrintConfig& edited,
                                                  const Slic3r::DynamicPrintConfig& presets,
                                                  const Slic3r::DynamicPrintConfig& project);

// The desktop refuses relative extruder addressing without a reset at each layer (Print::validate), and
// absolute addressing with one. Adds the reset where a printer with relative addressing has no layer
// change code.
void add_missing_extruder_reset(Slic3r::DynamicPrintConfig& config);

// High-level rule evaluation entry points
RuleResult evaluate_print_rules(const Slic3r::DynamicPrintConfig& full_config, const RuleContext& context = {});
RuleResult evaluate_printer_rules(const Slic3r::DynamicPrintConfig& full_config, const RuleContext& context = {});
RuleResult evaluate_filament_rules(const Slic3r::DynamicPrintConfig& full_config, const RuleContext& context = {});
RuleResult evaluate_sla_print_rules(const Slic3r::DynamicPrintConfig& full_config, const RuleContext& context = {});
RuleResult evaluate_sla_material_rules(const Slic3r::DynamicPrintConfig& full_config, const RuleContext& context = {});

// Individual rule evaluation functions (matching ConfigManipulation.cpp)
void update_print_fff_config(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);
void toggle_print_fff_options(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);

void check_layer_height(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);

void check_filament_rules(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);
void check_nozzle_recommended_temperature_range(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);
void check_nozzle_temperature_range(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);
void check_nozzle_temperature_initial_layer_range(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);
void check_adaptive_pressure_advance_model(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);
void check_filament_max_volumetric_speed(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);
void check_filament_ironing_spacing(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);
void check_chamber_temperature(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);
void check_chamber_minimal_temperature(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);

void update_print_sla_config(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);
void toggle_print_sla_options(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);

// Tab.cpp rule evaluation functions
void toggle_printer_options(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);
void toggle_filament_options(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);
void toggle_sla_material_options(const Slic3r::DynamicPrintConfig& config, const RuleContext& context, RuleResult& result);

} // namespace OrcaWeb
