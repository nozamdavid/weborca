#pragma once

#include <nlohmann/json.hpp>
#include <map>
#include <optional>
#include <vector>
#include <string>

#include "libslic3r/Model.hpp"
#include "libslic3r/PrintConfig.hpp"
#include "libslic3r/Format/bbs_3mf.hpp"
#include "libslic3r/GCode/WipeTowerEstimate.hpp"

namespace OrcaEngine {

// Column count for grid layout matching desktop PartPlate.hpp
int computeColumnCount(size_t count);

// Plate stride calculation
void getPlateStride(double bed_width, double bed_depth, double& stride_x, double& stride_y);

// Bed dimensions from printable_area / printable_height
void getBedDimensions(const Slic3r::DynamicPrintConfig& config, double& width, double& depth, double& height);

// Compute world origin for plate index in grid layout
Slic3r::Vec3d computePlateOrigin(int index, size_t total_plates, double bed_width, double bed_depth);

// The space of a plate whose origin is `origin`: the bed's own bounds, up to the printable height.
Slic3r::BoundingBoxf3 plateBox(const Slic3r::Vec3d& origin, const Slic3r::DynamicPrintConfig& config);

// Desktop keeps objects on the bed (ensure_on_bed). It measures the first instance and moves them
// all; here each instance is seated by its own height, before plate membership and slicing see it.

// Lowest and highest point of one instance.
std::pair<double, double> instanceHeight(const Slic3r::ModelObject& object, const Slic3r::ModelInstance& instance);

// Puts one instance on the bed, unless its object has auto-drop switched off.
void dropInstance(Slic3r::ModelObject& object, Slic3r::ModelInstance& instance);
// Every instance, for meshes that were loaded, cut or split.
void dropToBed(Slic3r::ModelObject& object);
// The instances an edited mesh leaves crossing the bed. One wholly below it stays there.
void dropSunk(Slic3r::ModelObject& object);

// The heights of all instances by instance id, taken before a job.
using InstanceHeights = std::map<size_t, std::pair<double, double>>;
InstanceHeights instanceHeights(const Slic3r::Model& model);
// Seats what the job made, raised or lowered: a floating instance drops, a sunk one stays down and
// one the job buried comes up. An instance that already lay wholly below the bed stays there.
void seatEdited(Slic3r::Model& model, const InstanceHeights& before);
// An opened project: an object with several parts keeps its height, only a top under 0.05 mm is
// raised. Single parts drop when floating. Nothing else moves.
void seatOpened(Slic3r::Model& model);

// Assign model instances to plates based on spatial bounding box intersection. An instance that
// touches no plate is assigned to none.
void assignInstancesToPlates(
    const Slic3r::Model& model,
    const Slic3r::PlateDataPtrs& plates,
    const Slic3r::DynamicPrintConfig& config
);

// Moves new copies (from duplicate, clone or paste) to free space, so they never sit on top of
// other objects, excluded bed regions or the prime tower. Copies bound for the same plate keep their
// arrangement and move together. `towers` holds each plate's prime tower footprint in bed
// coordinates, undefined where a plate has none.
void placeCopies(
    Slic3r::Model& model,
    const Slic3r::PlateDataPtrs& plates,
    const Slic3r::DynamicPrintConfig& config,
    const std::vector<const Slic3r::ModelInstance*>& copies,
    const std::vector<Slic3r::BoundingBoxf>& towers
);

// The footprint of the prime tower a plate prints, from the filaments and the height on it, or
// nothing when the slicer prints none there. Assigns the instances to the plates first.
std::optional<Slic3r::WipeTowerFootprint> plateTowerFootprint(
    const Slic3r::DynamicPrintConfig& config,
    const Slic3r::Model& model,
    const Slic3r::PlateDataPtrs& plates,
    size_t plate
);

// Where a plate's prime tower stands: its configured corner (a plate without its own takes the
// first plate's), moved as far as needed to keep the tower and its brim on the bed. The preview,
// the placement of copies and slicing all use this, so they agree. `printed` is what
// plateTowerFootprint() gave for the plate.
Slic3r::Vec2d wipeTowerPosition(
    const Slic3r::DynamicPrintConfig& config,
    const Slic3r::Model& model,
    const Slic3r::PlateDataPtrs& plates,
    size_t plate,
    std::optional<Slic3r::WipeTowerFootprint> printed
);

// Wipe tower per-plate placement matching desktop PartPlate.cpp
void updateWipeTowerPosition(
    Slic3r::DynamicPrintConfig& config,
    Slic3r::Model& model,
    const Slic3r::PlateDataPtrs& plates,
    int plate_idx = -1
);

// Engine operations
nlohmann::json listPlates(
    const Slic3r::Model& model,
    Slic3r::PlateDataPtrs& plates,
    const Slic3r::DynamicPrintConfig& config
);

nlohmann::json addPlate(
    const nlohmann::json& args,
    Slic3r::Model& model,
    Slic3r::PlateDataPtrs& plates,
    Slic3r::DynamicPrintConfig& config
);

nlohmann::json duplicatePlate(
    const nlohmann::json& args,
    Slic3r::Model& model,
    Slic3r::PlateDataPtrs& plates,
    Slic3r::DynamicPrintConfig& config
);

nlohmann::json deletePlate(
    const nlohmann::json& args,
    Slic3r::Model& model,
    Slic3r::PlateDataPtrs& plates,
    Slic3r::DynamicPrintConfig& config
);

nlohmann::json setPlateConfig(
    const nlohmann::json& args,
    Slic3r::PlateDataPtrs& plates
);

} // namespace OrcaEngine
