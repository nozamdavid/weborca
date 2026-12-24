#include "PlateOps.hpp"

#include "libslic3r/Format/bbs_3mf.hpp"
#include "libslic3r/FilamentMixer.hpp"
#include "libslic3r/GCode/WipeTower.hpp"
#include "libslic3r/GCode/WipeTowerEstimate.hpp"
#include "libslic3r/BoundingBox.hpp"
#include "libslic3r/ClipperUtils.hpp"
#include "libslic3r/Print.hpp"
#include "libslic3r/Exception.hpp"

#include <cmath>
#include <algorithm>
#include <limits>
#include <set>
#include <map>
#include <tuple>

namespace OrcaEngine {

static constexpr double LOGICAL_PART_PLATE_GAP = 1.0 / 5.0; // 0.2

int computeColumnCount(size_t count) {
    if (count <= 0) return 1;
    float value = std::sqrt(static_cast<float>(count));
    float round_value = std::round(value);
    int cols;
    if (value > round_value)
        cols = static_cast<int>(round_value) + 1;
    else
        cols = static_cast<int>(round_value);
    return std::max(1, cols);
}

void getPlateStride(double bed_width, double bed_depth, double& stride_x, double& stride_y) {
    stride_x = bed_width * (1.0 + LOGICAL_PART_PLATE_GAP);
    stride_y = bed_depth * (1.0 + LOGICAL_PART_PLATE_GAP);
}

// The bed relative to its plate's origin. It need not start at 0: some beds have the origin in the
// middle, others have a margin.
static Slic3r::BoundingBoxf bed_bounds(const Slic3r::DynamicPrintConfig& config) {
    Slic3r::BoundingBoxf bounds;
    if (const auto* shape = config.opt<Slic3r::ConfigOptionPoints>("printable_area"); shape && !shape->values.empty()) {
        for (const auto& p : shape->values)
            bounds.merge(p);
    }
    if (!bounds.defined)
        bounds = Slic3r::BoundingBoxf(Slic3r::Vec2d(0., 0.), Slic3r::Vec2d(256., 256.));
    return bounds;
}

void getBedDimensions(const Slic3r::DynamicPrintConfig& config, double& width, double& depth, double& height) {
    const Slic3r::BoundingBoxf bed = bed_bounds(config);
    width = bed.size().x();
    depth = bed.size().y();
    height = config.has("printable_height") ? config.opt_float("printable_height") : 256.0;
}

Slic3r::BoundingBoxf3 plateBox(const Slic3r::Vec3d& origin, const Slic3r::DynamicPrintConfig& config) {
    const Slic3r::BoundingBoxf bed = bed_bounds(config);
    double width, depth, height;
    getBedDimensions(config, width, depth, height);
    return Slic3r::BoundingBoxf3(origin + Slic3r::Vec3d(bed.min.x(), bed.min.y(), 0.),
                                 origin + Slic3r::Vec3d(bed.max.x(), bed.max.y(), height));
}

Slic3r::Vec3d computePlateOrigin(int index, size_t total_plates, double bed_width, double bed_depth) {
    int cols = computeColumnCount(total_plates);
    double stride_x, stride_y;
    getPlateStride(bed_width, bed_depth, stride_x, stride_y);
    int row = index / cols;
    int col = index % cols;
    return Slic3r::Vec3d(col * stride_x, -row * stride_y, 0.0);
}

namespace {

void raise_instance(Slic3r::ModelObject& object, Slic3r::ModelInstance& instance, double shift)
{
    if (shift == 0.)
        return;
    instance.set_offset(Slic3r::Z, instance.get_offset(Slic3r::Z) + shift);
    object.invalidate_bounding_box();
}

} // namespace

std::pair<double, double> instanceHeight(const Slic3r::ModelObject& object, const Slic3r::ModelInstance& instance)
{
    double low = std::numeric_limits<double>::max(), high = -low;
    for (const auto* volume : object.volumes) {
        if (!volume->is_model_part())
            continue;
        const Slic3r::Transform3d matrix = instance.get_matrix() * volume->get_matrix();
        const Slic3r::Vec3d row = matrix.linear().row(2);
        // The hull reaches as far up and down as the mesh and has far fewer points.
        const auto& hull = volume->get_convex_hull().its.vertices;
        for (const auto& point : hull.empty() ? volume->mesh().its.vertices : hull) {
            const double z = row.dot(point.template cast<double>()) + matrix.translation().z();
            low  = std::min(low, z);
            high = std::max(high, z);
        }
    }
    return {low, high};
}

void dropInstance(Slic3r::ModelObject& object, Slic3r::ModelInstance& instance)
{
    if (object.auto_drop && object.parts_count() > 0)
        raise_instance(object, instance, -instanceHeight(object, instance).first);
}

void dropToBed(Slic3r::ModelObject& object)
{
    for (auto* instance : object.instances)
        dropInstance(object, *instance);
}

void dropSunk(Slic3r::ModelObject& object)
{
    for (auto* instance : object.instances) {
        const auto [low, high] = instanceHeight(object, *instance);
        if (low < Slic3r::SINKING_Z_THRESHOLD && high >= 0.)
            dropInstance(object, *instance);
    }
}

InstanceHeights instanceHeights(const Slic3r::Model& model)
{
    InstanceHeights heights;
    for (const auto* object : model.objects)
        if (object->parts_count() > 0)
            for (const auto* instance : object->instances)
                heights.emplace(instance->id().id, instanceHeight(*object, *instance));
    return heights;
}

void seatEdited(Slic3r::Model& model, const InstanceHeights& before)
{
    for (auto* object : model.objects) {
        const size_t parts = object->parts_count();
        if (!object->auto_drop || parts == 0)
            continue;
        for (auto* instance : object->instances) {
            const auto [low, high] = instanceHeight(*object, *instance);
            const auto old = before.find(instance->id().id);
            const bool known = old != before.end();
            if (known && std::abs(low - old->second.first) < EPSILON && std::abs(high - old->second.second) < EPSILON)
                continue;
            if (low >= Slic3r::SINKING_Z_THRESHOLD)
                raise_instance(*object, *instance, -low);
            else if (known && old->second.second < 0.)
                continue;
            else if (parts == 1)
                raise_instance(*object, *instance, high < 0. ? -low : 0.);
            else
                raise_instance(*object, *instance, std::max(0., Slic3r::SINKING_MIN_Z_THRESHOLD - high));
        }
    }
}

void seatOpened(Slic3r::Model& model)
{
    for (auto* object : model.objects) {
        const size_t parts = object->parts_count();
        if (!object->auto_drop || parts == 0)
            continue;
        for (auto* instance : object->instances) {
            const auto [low, high] = instanceHeight(*object, *instance);
            if (parts == 1 && low >= Slic3r::SINKING_Z_THRESHOLD)
                raise_instance(*object, *instance, -low);
            else if (parts > 1)
                raise_instance(*object, *instance, std::max(0., Slic3r::SINKING_MIN_Z_THRESHOLD - high));
        }
    }
}

void assignInstancesToPlates(
    const Slic3r::Model& model,
    const Slic3r::PlateDataPtrs& plates,
    const Slic3r::DynamicPrintConfig& config
) {
    if (plates.empty()) return;

    double bed_width, bed_depth, bed_height;
    getBedDimensions(config, bed_width, bed_depth, bed_height);

    for (auto* p : plates) {
        p->objects_and_instances.clear();
    }

    std::vector<Slic3r::BoundingBoxf3> plate_boxes;
    plate_boxes.reserve(plates.size());
    for (size_t k = 0; k < plates.size(); ++k)
        plate_boxes.push_back(plateBox(computePlateOrigin(static_cast<int>(k), plates.size(), bed_width, bed_depth), config));

    // As on desktop, an instance that touches no plate belongs to none, and no plate prints it.
    for (size_t oi = 0; oi < model.objects.size(); ++oi) {
        const auto* obj = model.objects[oi];
        for (size_t ii = 0; ii < obj->instances.size(); ++ii) {
            const Slic3r::BoundingBoxf3 inst_bbox = obj->instance_convex_hull_bounding_box(ii);
            for (size_t k = 0; k < plates.size(); ++k) {
                if (plate_boxes[k].intersects(inst_bbox)) {
                    plates[k]->objects_and_instances.emplace_back(static_cast<int>(oi), static_cast<int>(ii));
                    break;
                }
            }
        }
    }
}

// Desktop's slot for what is on no plate (PartPlateList::compute_origin_for_unprintable): the first
// grid cell that holds no plate.
static Slic3r::Vec3d parking_origin(size_t plates, double bed_width, double bed_depth) {
    const int cols = computeColumnCount(plates);
    if (plates != static_cast<size_t>(cols * cols))
        return computePlateOrigin(static_cast<int>(plates), plates, bed_width, bed_depth);
    double stride_x, stride_y;
    getPlateStride(bed_width, bed_depth, stride_x, stride_y);
    return Slic3r::Vec3d(cols * stride_x, -(cols - 1) * stride_y, 0.0);
}

// The instances parked in that slot. Call after assignInstancesToPlates.
static std::vector<std::pair<int, int>> parked_instances(const Slic3r::Model& model, const Slic3r::PlateDataPtrs& plates,
                                                         const Slic3r::DynamicPrintConfig& config) {
    std::set<std::pair<int, int>> on_a_plate;
    for (const auto* plate : plates)
        on_a_plate.insert(plate->objects_and_instances.begin(), plate->objects_and_instances.end());

    double bed_width, bed_depth, bed_height;
    getBedDimensions(config, bed_width, bed_depth, bed_height);
    const Slic3r::BoundingBoxf3 slot = plateBox(parking_origin(plates.size(), bed_width, bed_depth), config);

    std::vector<std::pair<int, int>> parked;
    for (size_t oi = 0; oi < model.objects.size(); ++oi)
        for (size_t ii = 0; ii < model.objects[oi]->instances.size(); ++ii)
            if (!on_a_plate.count({static_cast<int>(oi), static_cast<int>(ii)}) &&
                slot.intersects(model.objects[oi]->instance_convex_hull_bounding_box(ii)))
                parked.emplace_back(static_cast<int>(oi), static_cast<int>(ii));
    return parked;
}

static void shift_instances(Slic3r::Model& model, const std::vector<std::pair<int, int>>& refs, const Slic3r::Vec3d& shift) {
    if (Slic3r::is_approx(shift.norm(), 0.0))
        return;
    for (const auto& [object, instance] : refs) {
        auto* inst = model.objects.at(object)->instances.at(instance);
        inst->set_offset(inst->get_offset() + shift);
    }
}

// How far a desktop brim or raft reaches beyond the part. An automatic brim is only known after slicing.
static double footprint_expansion(const Slic3r::ModelObject& object, const Slic3r::DynamicPrintConfig& config) {
    const auto value = [&](const char* key) -> const Slic3r::ConfigOption* {
        const Slic3r::ConfigOption* own = object.config.option(key);
        return own ? own : config.option(key);
    };
    const auto number = [&](const char* key) {
        const Slic3r::ConfigOption* option = value(key);
        return option ? option->getFloat() : 0.;
    };
    double expansion = 0.;
    if (const Slic3r::ConfigOption* type = value("brim_type")) {
        const int brim = type->getInt();
        if (brim != Slic3r::btAutoBrim && brim != Slic3r::btInnerOnly && brim != Slic3r::btNoBrim)
            expansion = number("brim_width") + number("brim_object_gap");
    }
    // A raft also grows to whole cells of the support grid.
    if (const Slic3r::ConfigOption* layers = value("raft_layers"); layers && layers->getInt() > 0)
        expansion = std::max(expansion, number("raft_expansion") + number("raft_first_layer_expansion") +
                                        number("support_base_pattern_spacing"));
    return expansion;
}

// Desktop's clearance between objects printed one by one (Print::sequential_print_clearance_valid),
// or 0 on a plate that prints by layer.
static double sequential_distance(const Slic3r::DynamicPrintConfig& config) {
    const Slic3r::ConfigOption* sequence = config.option("print_sequence");
    if (!sequence || sequence->getInt() != static_cast<int>(Slic3r::PrintSequence::ByObject))
        return 0.;
    double distance = config.opt_float("extruder_clearance_radius");
    const Slic3r::ConfigOption* skirt = config.option("skirt_type");
    if (skirt && skirt->getInt() == Slic3r::stPerObject && config.opt_int("skirt_loops") > 0) {
        const auto& nozzles = config.option<Slic3r::ConfigOptionFloats>("nozzle_diameter")->values;
        distance += 2. * (config.opt_float("skirt_distance") +
                          config.opt_int("skirt_loops") * *std::max_element(nozzles.begin(), nozzles.end()));
    }
    return distance;
}

void placeCopies(
    Slic3r::Model& model,
    const Slic3r::PlateDataPtrs& plates,
    const Slic3r::DynamicPrintConfig& config,
    const std::vector<const Slic3r::ModelInstance*>& copies,
    const std::vector<Slic3r::BoundingBoxf>& towers
) {
    // Desktop keeps 1 mm between a pasted object and its neighbour (GLCanvas3D::get_empty_cells).
    constexpr double gap = 1.0;

    double bed_width, bed_depth, bed_height;
    getBedDimensions(config, bed_width, bed_depth, bed_height);

    std::vector<Slic3r::Vec2d> bed;
    if (const auto* shape = config.opt<Slic3r::ConfigOptionPoints>("printable_area"); shape && shape->values.size() > 2)
        bed = shape->values;
    else
        bed = { { 0., 0. }, { bed_width, 0. }, { bed_width, bed_depth }, { 0., bed_depth } };
    const std::vector<Slic3r::BedExcludeRegion> excluded = Slic3r::get_bed_excluded_regions(config);

    const size_t plate_count = std::max<size_t>(1, plates.size());
    std::vector<Slic3r::BoundingBoxf> plate_boxes;
    std::vector<Slic3r::Vec2d> plate_origins;
    for (size_t k = 0; k < plate_count; ++k) {
        plate_origins.emplace_back(computePlateOrigin(static_cast<int>(k), plate_count, bed_width, bed_depth).head<2>());
        Slic3r::BoundingBoxf box;
        for (const auto& point : bed) box.merge(Slic3r::Vec2d(point + plate_origins[k]));
        plate_boxes.push_back(box);
    }

    // Each copy goes to the plate nearest its requested position. Everything else is an obstacle.
    const std::set<const Slic3r::ModelInstance*> moving(copies.begin(), copies.end());
    std::vector<std::pair<Slic3r::BoundingBoxf, double>> occupied; // footprint and brim or raft around it
    std::map<size_t, std::vector<std::pair<Slic3r::ModelObject*, size_t>>> groups;
    std::map<size_t, Slic3r::BoundingBoxf> group_boxes;
    std::map<size_t, double> group_expansions, group_heights;
    for (auto* object : model.objects) {
        const double expansion = footprint_expansion(*object, config);
        for (size_t i = 0; i < object->instances.size(); ++i) {
            const Slic3r::BoundingBoxf3 box3 = object->instance_convex_hull_bounding_box(i);
            const Slic3r::BoundingBoxf box(box3.min.head<2>(), box3.max.head<2>());
            if (moving.count(object->instances[i]) == 0) {
                occupied.emplace_back(box, expansion);
                continue;
            }
            size_t plate = 0;
            double nearest = std::numeric_limits<double>::max();
            for (size_t k = 0; k < plate_count; ++k) {
                const double distance = plate_boxes[k].contains(box.center()) ? -1. :
                    (plate_boxes[k].center() - box.center()).squaredNorm();
                if (distance < nearest) { nearest = distance; plate = k; }
            }
            groups[plate].emplace_back(object, i);
            group_boxes[plate].merge(box.min);
            group_boxes[plate].merge(box.max);
            group_expansions[plate] = std::max(group_expansions[plate], expansion);
            group_heights[plate] = std::max(group_heights[plate], box3.max.z());
        }
    }

    for (const auto& [plate, group] : groups) {
        const Slic3r::Vec2d requested = group_boxes[plate].min;
        const Slic3r::Vec2d size = group_boxes[plate].size();
        const Slic3r::Vec2d origin = plate_origins[plate];
        const double expansion = group_expansions[plate];
        const Slic3r::Vec2d edge = Slic3r::Vec2d::Constant(expansion);

        Slic3r::Polygon bed_polygon;
        for (const auto& point : bed)
            bed_polygon.points.push_back(Slic3r::Point::new_scale(point.x() + origin.x(), point.y() + origin.y()));
        const Slic3r::Polygons bed_area = Slic3r::offset(bed_polygon, float(scale_(EPSILON)));
        const Slic3r::BoundingBoxf& box = plate_boxes[plate];

        Slic3r::Polygons regions;
        std::vector<Slic3r::Vec2d> corners; // of the excluded regions, where a copy can sit against one
        for (const auto& region : excluded) {
            if (region.has_z_range && region.z_min >= group_heights[plate]) continue; // above these parts
            Slic3r::Polygon polygon = region.polygon;
            polygon.make_counter_clockwise();
            polygon.translate(Slic3r::Point::new_scale(origin.x(), origin.y()));
            for (const auto& point : polygon.points)
                corners.emplace_back(Slic3r::unscale<double>(point.x()), Slic3r::unscale<double>(point.y()));
            regions.push_back(std::move(polygon));
        }
        const Slic3r::Polygons allowed = Slic3r::diff(bed_area, regions);

        // Where the copies' own box may not be: around every other object, by the gap and both brims
        // or rafts (more when the plate prints object by object), and around the prime tower.
        Slic3r::DynamicPrintConfig plate_config = config;
        if (plate < plates.size()) plate_config.apply(plates[plate]->config);
        const double sequential = sequential_distance(plate_config);
        std::vector<Slic3r::BoundingBoxf> obstacles;
        const auto keep_out = [&](const Slic3r::BoundingBoxf& other, double distance) {
            const Slic3r::BoundingBoxf taken(other.min - Slic3r::Vec2d::Constant(distance), other.max + Slic3r::Vec2d::Constant(distance));
            // Only what reaches this plate can be in the way.
            if (taken.min.x() < box.max.x() && box.min.x() < taken.max.x() && taken.min.y() < box.max.y() && box.min.y() < taken.max.y())
                obstacles.push_back(taken);
        };
        for (const auto& [other, other_expansion] : occupied)
            keep_out(other, std::max(gap + expansion + other_expansion, sequential));
        if (plate < towers.size() && towers[plate].defined)
            keep_out(Slic3r::BoundingBoxf(towers[plate].min + origin, towers[plate].max + origin), gap + expansion);

        const auto clear = [&](const Slic3r::Vec2d& min) {
            const Slic3r::Vec2d max = min + size;
            for (const auto& other : obstacles)
                if (min.x() < other.max.x() - EPSILON && other.min.x() + EPSILON < max.x() &&
                    min.y() < other.max.y() - EPSILON && other.min.y() + EPSILON < max.y())
                    return false;
            return true;
        };
        const auto fits = [&](const Slic3r::Vec2d& min) {
            if (!clear(min)) return false;
            const Slic3r::Vec2d max = min + size;
            // The part with its brim or raft has to be on the bed and off the excluded regions.
            const Slic3r::Vec2d low = min - edge, high = max + edge;
            Slic3r::Polygon rectangle;
            rectangle.points = { Slic3r::Point::new_scale(low.x(), low.y()), Slic3r::Point::new_scale(high.x(), low.y()),
                                 Slic3r::Point::new_scale(high.x(), high.y()), Slic3r::Point::new_scale(low.x(), high.y()) };
            // A corner off a round bed settles it without looking further.
            for (const auto& corner : rectangle.points)
                if (!Slic3r::contains(bed_area, corner)) return false;
            // Touching a region is fine, so test a rectangle that is smaller by EPSILON.
            return Slic3r::diff(Slic3r::offset(rectangle, float(-scale_(EPSILON))), allowed).empty();
        };

        Slic3r::Vec2d target = requested;
        if (!fits(target)) {
            // A free spot, if there is one, can be slid against a bed edge, a neighbour or an
            // excluded region, so trying those positions is enough. Take the one closest to the
            // requested position. The middle of the plate is inside a round bed.
            std::vector<double> xs { requested.x(), box.min.x() + expansion, box.max.x() - size.x() - expansion,
                                     box.center().x() - size.x() / 2 };
            std::vector<double> ys { requested.y(), box.min.y() + expansion, box.max.y() - size.y() - expansion,
                                     box.center().y() - size.y() / 2 };
            for (const auto& other : obstacles) {
                xs.insert(xs.end(), { other.max.x(), other.min.x() - size.x() });
                ys.insert(ys.end(), { other.max.y(), other.min.y() - size.y() });
            }
            for (const auto& corner : corners) {
                xs.insert(xs.end(), { corner.x() + expansion, corner.x() - size.x() - expansion });
                ys.insert(ys.end(), { corner.y() + expansion, corner.y() - size.y() - expansion });
            }
            // Nearest coordinates first and each only once. Equally near ones keep the order above.
            const auto nearest_first = [](const std::vector<double>& values, double from) {
                std::set<double> seen;
                std::vector<std::pair<double, size_t>> order;
                for (size_t i = 0; i < values.size(); ++i)
                    if (seen.insert(values[i]).second) order.emplace_back(std::abs(values[i] - from), i);
                std::sort(order.begin(), order.end());
                return order;
            };
            const auto x_order = nearest_first(xs, requested.x());
            const auto y_order = nearest_first(ys, requested.y());
            std::sort(obstacles.begin(), obstacles.end(),
                      [](const Slic3r::BoundingBoxf& a, const Slic3r::BoundingBoxf& b) { return a.min.y() < b.min.y(); });

            std::tuple<double, size_t, size_t> best { std::numeric_limits<double>::max(), 0, 0 };
            std::vector<std::pair<double, double>> blocked; // the y ranges the obstacles take at one x
            for (const auto& [x_distance, ix] : x_order) {
                const double x = xs[ix];
                if (x_distance * x_distance > std::get<0>(best)) break;
                if (x < box.min.x() - EPSILON || x + size.x() > box.max.x() + EPSILON) continue;
                blocked.clear();
                for (const auto& obstacle : obstacles) {
                    if (x >= obstacle.max.x() || obstacle.min.x() >= x + size.x()) continue;
                    const double from = obstacle.min.y() - size.y(), to = obstacle.max.y();
                    if (blocked.empty() || from >= blocked.back().second) blocked.emplace_back(from, to);
                    else blocked.back().second = std::max(blocked.back().second, to);
                }
                for (const auto& [y_distance, iy] : y_order) {
                    const double y = ys[iy];
                    const std::tuple<double, size_t, size_t> candidate { x_distance * x_distance + y_distance * y_distance, ix, iy };
                    if (std::get<0>(candidate) > std::get<0>(best)) break;
                    if (!(candidate < best) || y < box.min.y() - EPSILON || y + size.y() > box.max.y() + EPSILON) continue;
                    // Skip what is clearly taken; fits() decides the rest.
                    const auto next = std::lower_bound(blocked.begin(), blocked.end(), y,
                                                       [](const std::pair<double, double>& range, double value) { return range.first < value; });
                    if (next != blocked.begin() && y > std::prev(next)->first + EPSILON && y < std::prev(next)->second - EPSILON) continue;
                    if (!fits({ x, y })) continue;
                    best = candidate;
                    target = { x, y };
                    break;
                }
            }
            if (std::get<0>(best) == std::numeric_limits<double>::max()) {
                // The corners of a box can hang off a round or notched bed where the parts do not,
                // so try their own outline in the middle of the bed before giving up.
                const Slic3r::Point centroid = bed_polygon.centroid();
                const Slic3r::Vec2d middle = Slic3r::Vec2d(Slic3r::unscale<double>(centroid.x()), Slic3r::unscale<double>(centroid.y())) - size / 2;
                Slic3r::Polygons outline;
                for (const auto& [object, i] : group)
                    outline.push_back(object->convex_hull_2d(object->instances[i]->get_matrix()));
                outline = Slic3r::offset(outline, float(scale_(expansion - EPSILON)));
                for (auto& polygon : outline)
                    polygon.translate(Slic3r::Point::new_scale(middle.x() - requested.x(), middle.y() - requested.y()));
                if (clear(middle) && Slic3r::diff(outline, allowed).empty()) {
                    target = middle;
                } else {
                    // The plate is full: park above every plate and object, never on top of another.
                    double top = 0.;
                    for (const auto& other : plate_boxes) top = std::max(top, other.max.y());
                    for (const auto& other : occupied) top = std::max(top, other.first.max.y());
                    target = Slic3r::Vec2d(requested.x(), top + gap);
                }
            }
        }

        const Slic3r::Vec2d move = target - requested;
        for (const auto& [object, i] : group) {
            auto* instance = object->instances[i];
            instance->set_offset(instance->get_offset() + Slic3r::Vec3d(move.x(), move.y(), 0.));
            object->invalidate_bounding_box();
            const Slic3r::BoundingBoxf3 placed = object->instance_convex_hull_bounding_box(i);
            occupied.emplace_back(Slic3r::BoundingBoxf(placed.min.head<2>(), placed.max.head<2>()),
                                  footprint_expansion(*object, config));
        }
    }
}

namespace {

// The copies a plate prints, by object.
using PrintedCopies = std::map<const Slic3r::ModelObject*, std::vector<const Slic3r::ModelInstance*>>;

PrintedCopies printedCopies(const Slic3r::Model& model, const Slic3r::PlateData& plate)
{
    PrintedCopies objects;
    for (const auto& [object_index, instance_index] : plate.objects_and_instances) {
        const auto* object = model.objects[object_index];
        const auto* instance = object->instances[instance_index];
        if (object->printable && instance->printable)
            objects[object].push_back(instance);
    }
    return objects;
}

// The height the tower is sized for, with the print's shrinkage compensation in Z.
double towerHeight(const PrintedCopies& objects, double compensation = 1.0)
{
    double height = 20.0;
    for (const auto& [object, instances] : objects)
        for (const auto* instance : instances)
            height = std::max(height, compensation * instanceHeight(*object, *instance).second);
    return height;
}

// The filaments these copies print with, chosen as Print::extruders() chooses them: by the regions Print::apply()
// makes of their parts, height ranges and modifiers, painting, supports, tool changes and the tower's own filament.
std::set<unsigned int> printedFilaments(const Slic3r::DynamicPrintConfig& config, const Slic3r::Model& model,
                                        const Slic3r::PlateData& plate, const PrintedCopies& objects,
                                        const Slic3r::Vec3d& shrinkage)
{
    Slic3r::PrintConfig print_config;
    print_config.apply(config, true);
    Slic3r::PrintRegionConfig region_defaults;
    region_defaults.apply(config, true);
    Slic3r::PrintObjectConfig object_defaults;
    object_defaults.apply(config, true);
    const size_t slots = print_config.filament_diameter.values.size();
    std::vector<int> variant_index; // only the filament choices are read here

    std::vector<Slic3r::PrintObjectConfig> object_configs;
    bool has_brim = false;
    for (const auto& [object, instances] : objects) {
        object_configs.push_back(Slic3r::PrintObject::object_config_from_model_object(object_defaults, *object, slots, variant_index));
        has_brim = has_brim || Slic3r::PrintObject::has_brim(object_configs.back(), *object);
    }

    std::vector<unsigned int> used;
    auto object_config = object_configs.begin();
    for (const auto& [object, instances] : objects) {
        // Copies transformed alike share one print object and its regions, as in Print::apply(). An object of one part
        // prints the same filaments however its copy is turned about Z, so only the Z placement tells its copies apart.
        const bool one_part = object->volumes.size() == 1;
        std::vector<Slic3r::Transform3d> trafos;
        for (const auto* instance : instances) {
            Slic3r::Transform3d trafo = instance->get_transformation().get_matrix_with_applied_shrinkage_compensation(shrinkage);
            trafo.translation().head<2>().setZero();
            if (std::none_of(trafos.begin(), trafos.end(), [&](const auto& other) {
                    return one_part ? other.matrix().row(2).isApprox(trafo.matrix().row(2)) : other.matrix() == trafo.matrix();
                }))
                trafos.push_back(trafo);
        }
        const float compensation = object->is_mm_painted() ? 0.f : float(object_config->xy_contour_compensation.value);
        for (const auto& trafo : trafos)
            Slic3r::Print::append_region_extruders(*object, trafo, print_config, region_defaults, compensation, has_brim, used);
        Slic3r::Print::append_model_object_extruders(*object, used);
        if (Slic3r::PrintObject::has_support_material(*object_config))
            Slic3r::Print::append_support_extruders(*object_config, unsigned(slots), used);
        ++object_config;
    }
    if (const auto found = model.plates_custom_gcodes.find(plate.plate_index); found != model.plates_custom_gcodes.end())
        for (const auto& item : found->second.gcodes)
            if (item.type == Slic3r::CustomGCode::ToolChange && item.extruder > 0)
                used.push_back(item.extruder - 1);

    std::set<unsigned int> filaments;
    for (const unsigned int filament : used)
        if (filament < slots)
            filaments.insert(filament);
    if (const int tower = print_config.wipe_tower_filament.value; tower > 0 && size_t(tower) <= slots && filaments.size() > 1)
        filaments.insert(tower - 1);
    return filaments;
}

} // namespace

std::optional<Slic3r::WipeTowerFootprint> plateTowerFootprint(
    const Slic3r::DynamicPrintConfig& config,
    const Slic3r::Model& model,
    const Slic3r::PlateDataPtrs& plates,
    size_t plate
) {
    // Plates list their instances by index, so any model edit leaves the lists wrong until this runs.
    assignInstancesToPlates(model, plates, config);
    if (plate >= plates.size())
        return std::nullopt;

    // Configured filament slots alone do not require a tower. Only printable geometry on this
    // plate (including material painting) contributes tools.
    const auto objects = printedCopies(model, *plates[plate]);
    if (objects.empty())
        return std::nullopt;
    const Slic3r::Vec3d shrinkage = Slic3r::Print::shrinkage_compensation_of(model, config, plates[plate]->plate_index);
    const auto filaments = printedFilaments(config, model, *plates[plate], objects, shrinkage);
    const double height = towerHeight(objects, shrinkage.z());
    size_t copies = 0;
    for (const auto& [object, instances] : objects)
        copies += instances.size();
    const auto* mixed = config.option<Slic3r::ConfigOptionBools>("filament_is_mixed");
    if (filaments.empty() || !Slic3r::prime_tower_is_printed(config, int(filaments.size()), int(copies),
                                                             mixed && Slic3r::has_any_mixed_filament(mixed->values)))
        return std::nullopt;
    const Slic3r::WipeTowerType type = Slic3r::resolve_wipe_tower_type(config);
    const double layer_height = config.has("layer_height") ? config.opt_float("layer_height") : 0.2;
    auto footprint = Slic3r::estimate_wipe_tower_footprint(config, type, {filaments.begin(), filaments.end()}, layer_height, height);
    if (Slic3r::is_approx(footprint.width, 0.0) || Slic3r::is_approx(footprint.depth, 0.0))
        footprint = Slic3r::estimate_wipe_tower_footprint(config, type, {0, 1}, layer_height, height);
    return footprint;
}

Slic3r::Vec2d wipeTowerPosition(
    const Slic3r::DynamicPrintConfig& config,
    const Slic3r::Model& model,
    const Slic3r::PlateDataPtrs& plates,
    size_t plate,
    std::optional<Slic3r::WipeTowerFootprint> printed
) {
    const auto coordinate = [&](const char* key, double fallback) {
        const auto* values = config.opt<Slic3r::ConfigOptionFloats>(key);
        if (!values || values->values.empty())
            return static_cast<float>(fallback);
        return static_cast<float>(values->values[plate < values->values.size() ? plate : 0]);
    };
    float x = coordinate("wipe_tower_x", 165.0);
    float y = coordinate("wipe_tower_y", 250.0);

    double bed_width, bed_depth, bed_height;
    getBedDimensions(config, bed_width, bed_depth, bed_height);

    Slic3r::BoundingBoxf bed_bbox;
    if (const auto* bed_shape_opt = config.opt<Slic3r::ConfigOptionPoints>("printable_area");
        bed_shape_opt && !bed_shape_opt->values.empty()) {
        for (const auto& p : bed_shape_opt->values)
            bed_bbox.merge(p);
    }
    double x_min = bed_bbox.defined ? bed_bbox.min.x() : 0.0;
    double x_max = bed_bbox.defined ? bed_bbox.max.x() : bed_width;
    double y_min = bed_bbox.defined ? bed_bbox.min.y() : 0.0;
    double y_max = bed_bbox.defined ? bed_bbox.max.y() : bed_depth;

    if (!printed) {
        // No tower is printed there: size the place kept for one.
        std::vector<unsigned int> filament_ids;
        int num_extruders = 1;
        if (const auto* nozzle_opt = config.opt<Slic3r::ConfigOptionFloats>("nozzle_diameter")) {
            num_extruders = nozzle_opt->values.size();
        }
        for (int i = 0; i < std::max(2, num_extruders); ++i) {
            filament_ids.push_back(static_cast<unsigned int>(i));
        }
        double layer_height = config.has("layer_height") ? config.opt_float("layer_height") : 0.2;
        const double max_height = plate < plates.size() ? towerHeight(printedCopies(model, *plates[plate])) : 20.0;
        Slic3r::WipeTowerType wt_type = Slic3r::resolve_wipe_tower_type(config);
        printed = Slic3r::estimate_wipe_tower_footprint(config, wt_type, filament_ids, layer_height, max_height);
        if (Slic3r::is_approx(printed->width, 0.0) || Slic3r::is_approx(printed->depth, 0.0)) {
            printed = Slic3r::estimate_wipe_tower_footprint(config, wt_type, {0, 1}, layer_height, max_height);
        }
    }
    const Slic3r::WipeTowerFootprint& footprint = *printed;
    Slic3r::Vec3d wt_size(footprint.width, footprint.depth, footprint.height);
    const float brim_width = static_cast<float>(footprint.brim_width);
    const float margin = static_cast<float>(WIPE_TOWER_AUTO_MARGIN) + brim_width;

    Slic3r::Points bed_points = Slic3r::get_bed_shape(config);
    if (bed_points.empty() && bed_bbox.defined) {
        if (const auto* bed_shape_opt = config.opt<Slic3r::ConfigOptionPoints>("printable_area")) {
            for (const auto& p : bed_shape_opt->values)
                bed_points.emplace_back(Slic3r::Point::new_scale(p.x(), p.y()));
        }
    }

    if (x + margin + wt_size(0) > x_max) {
        x = x_max - wt_size(0) - margin;
    } else if (x < margin + x_min) {
        x = margin + x_min;
    }

    if (y + margin + wt_size(1) > y_max) {
        y = y_max - wt_size(1) - margin;
    } else if (y < margin + y_min) {
        y = margin + y_min;
    }

    if (bed_points.size() >= 3) {
        Slic3r::Polygons bed{Slic3r::Polygon(bed_points)};
        const Slic3r::BoundingBox tower(
            Slic3r::Point::new_scale(x, y),
            Slic3r::Point::new_scale(x + wt_size(0), y + wt_size(1))
        );
        const Slic3r::Vec2f move = Slic3r::WipeTower::move_box_inside_polygon(
            tower, bed, Slic3r::scaled(margin)
        );
        x += move.x();
        y += move.y();
    }

    return Slic3r::Vec2d(x, y);
}

void updateWipeTowerPosition(
    Slic3r::DynamicPrintConfig& config,
    Slic3r::Model& model,
    const Slic3r::PlateDataPtrs& plates,
    int plate_idx
) {
    auto* wt_x_opt = config.opt<Slic3r::ConfigOptionFloats>("wipe_tower_x");
    auto* wt_y_opt = config.opt<Slic3r::ConfigOptionFloats>("wipe_tower_y");

    if (!wt_x_opt) {
        config.set_key_value("wipe_tower_x", new Slic3r::ConfigOptionFloats{ 165.0 });
        wt_x_opt = config.opt<Slic3r::ConfigOptionFloats>("wipe_tower_x");
    }
    if (!wt_y_opt) {
        config.set_key_value("wipe_tower_y", new Slic3r::ConfigOptionFloats{ 250.0 });
        wt_y_opt = config.opt<Slic3r::ConfigOptionFloats>("wipe_tower_y");
    }

    size_t num_plates = std::max<size_t>(1, plates.size());
    if (wt_x_opt->values.size() < num_plates) {
        double default_x = wt_x_opt->values.empty() ? 165.0 : wt_x_opt->values.front();
        wt_x_opt->values.resize(num_plates, default_x);
    }
    if (wt_y_opt->values.size() < num_plates) {
        double default_y = wt_y_opt->values.empty() ? 250.0 : wt_y_opt->values.front();
        wt_y_opt->values.resize(num_plates, default_y);
    }
    if (model.wipe_tower.positions.size() < num_plates) {
        model.wipe_tower.positions.resize(num_plates, Slic3r::Vec2d(wt_x_opt->values.front(), wt_y_opt->values.front()));
    }

    size_t start_idx = (plate_idx >= 0 && plate_idx < static_cast<int>(num_plates)) ? plate_idx : 0;
    size_t end_idx = (plate_idx >= 0 && plate_idx < static_cast<int>(num_plates)) ? (plate_idx + 1) : num_plates;

    for (size_t i = start_idx; i < end_idx; ++i) {
        const Slic3r::Vec2d position = wipeTowerPosition(config, model, plates, i, plateTowerFootprint(config, model, plates, i));
        wt_x_opt->values[i] = position.x();
        wt_y_opt->values[i] = position.y();
        model.wipe_tower.positions[i] = position;
    }
}

nlohmann::json listPlates(
    const Slic3r::Model& model,
    Slic3r::PlateDataPtrs& plates,
    const Slic3r::DynamicPrintConfig& config
) {
    if (plates.empty()) {
        auto* p = new Slic3r::PlateData();
        p->plate_index = 0;
        p->plate_name = "Plate 1";
        plates.push_back(p);
    }

    assignInstancesToPlates(model, plates, config);

    double bed_width, bed_depth, bed_height;
    getBedDimensions(config, bed_width, bed_depth, bed_height);

    nlohmann::json res = nlohmann::json::array();
    for (size_t k = 0; k < plates.size(); ++k) {
        const auto* p = plates[k];
        Slic3r::Vec3d origin = computePlateOrigin(static_cast<int>(k), plates.size(), bed_width, bed_depth);

        nlohmann::json p_json = nlohmann::json::object();
        p_json["index"] = static_cast<int>(k);
        p_json["name"] = p->plate_name.empty() ? ("Plate " + std::to_string(k + 1)) : p->plate_name;
        p_json["locked"] = p->locked;
        p_json["origin"] = {origin.x(), origin.y(), origin.z()};
        p_json["size"] = {bed_width, bed_depth, bed_height};

        nlohmann::json inst_pairs = nlohmann::json::array();
        for (const auto& pair : p->objects_and_instances) {
            if (pair.first >= 0 && static_cast<size_t>(pair.first) < model.objects.size()) {
                const auto* o = model.objects[pair.first];
                if (pair.second >= 0 && static_cast<size_t>(pair.second) < o->instances.size()) {
                    const auto* i = o->instances[pair.second];
                    inst_pairs.push_back({
                        {"objectId", o->id().id},
                        {"instanceId", i->id().id},
                        {"objectIndex", pair.first},
                        {"instanceIndex", pair.second}
                    });
                }
            }
        }
        p_json["instances"] = inst_pairs;

        nlohmann::json cfg_json = nlohmann::json::object();
        for (const std::string& key : p->config.keys()) {
            cfg_json[key] = p->config.opt_serialize(key);
        }
        p_json["config"] = cfg_json;
        p_json["filamentMaps"] = p->filament_maps;

        res.push_back(p_json);
    }
    return res;
}

nlohmann::json addPlate(
    const nlohmann::json& args,
    Slic3r::Model& model,
    Slic3r::PlateDataPtrs& plates,
    Slic3r::DynamicPrintConfig& config
) {
    if (plates.empty()) {
        auto* p0 = new Slic3r::PlateData();
        p0->plate_index = 0;
        p0->plate_name = "Plate 1";
        plates.push_back(p0);
    }

    double bed_width, bed_depth, bed_height;
    getBedDimensions(config, bed_width, bed_depth, bed_height);

    size_t old_count = plates.size();
    size_t new_count = old_count + 1;

    // The plates move when the column count changes, and the new plate takes the free cell, so what
    // is parked there moves on.
    assignInstancesToPlates(model, plates, config);
    const auto parked = parked_instances(model, plates, config);
    for (size_t i = 0; i < old_count; ++i)
        shift_instances(model, plates[i]->objects_and_instances,
            computePlateOrigin(static_cast<int>(i), new_count, bed_width, bed_depth) -
            computePlateOrigin(static_cast<int>(i), old_count, bed_width, bed_depth));
    shift_instances(model, parked, parking_origin(new_count, bed_width, bed_depth) - parking_origin(old_count, bed_width, bed_depth));

    auto* new_plate = new Slic3r::PlateData();
    new_plate->plate_index = static_cast<int>(old_count);
    std::string name = args.value("name", "Plate " + std::to_string(new_count));
    new_plate->plate_name = name;
    new_plate->locked = false;
    if (args.contains("config") && args["config"].is_object()) {
        for (const auto& [k, v] : args["config"].items()) {
            std::string sval = v.is_string() ? v.get<std::string>() : v.dump();
            try {
                new_plate->config.set_deserialize_strict(k, sval);
            } catch (...) {}
        }
    }
    plates.push_back(new_plate);

    updateWipeTowerPosition(config, model, plates, -1);
    assignInstancesToPlates(model, plates, config);

    return listPlates(model, plates, config);
}

nlohmann::json duplicatePlate(
    const nlohmann::json& args,
    Slic3r::Model& model,
    Slic3r::PlateDataPtrs& plates,
    Slic3r::DynamicPrintConfig& config
) {
    listPlates(model, plates, config);
    const int index = args.at("plateIndex").get<int>();
    if (index < 0 || static_cast<size_t>(index) >= plates.size())
        throw Slic3r::RuntimeError("Invalid plateIndex");
    const auto* source = plates[index];
    const auto plate_config = source->config;
    const auto filament_maps = source->filament_maps;
    const auto name = source->plate_name;
    double width, depth, height;
    getBedDimensions(config, width, depth, height);
    const auto origin = computePlateOrigin(index, plates.size(), width, depth);
    std::map<int, std::set<int>> selected;
    for (const auto& ref : source->objects_and_instances) selected[ref.first].insert(ref.second);
    Slic3r::Model snapshot;
    for (const auto& entry : selected) {
        const auto* object = model.objects.at(entry.first);
        auto* copy = snapshot.add_object(*object);
        for (size_t i = object->instances.size(); i-- > 0;)
            if (entry.second.count(static_cast<int>(i)) == 0) copy->delete_instance(i);
    }
    // Adding a plate can change the grid's column count and move existing
    // instances. The snapshot retains their original plate-local positions.
    addPlate({{"name", name + " (copy)"}}, model, plates, config);
    auto* target = plates.back();
    target->config = plate_config;
    target->filament_maps = filament_maps;
    const Slic3r::Vec3d shift = computePlateOrigin(target->plate_index, plates.size(), width, depth) - origin;
    for (const auto* object : snapshot.objects) {
        auto* copy = model.add_object(*object);
        copy->translate_instances(shift);
    }
    return listPlates(model, plates, config);
}

nlohmann::json deletePlate(
    const nlohmann::json& args,
    Slic3r::Model& model,
    Slic3r::PlateDataPtrs& plates,
    Slic3r::DynamicPrintConfig& config
) {
    if (plates.size() <= 1) {
        throw Slic3r::RuntimeError("Cannot delete the only plate");
    }

    int del_idx = -1;
    if (args.contains("plateIndex")) {
        del_idx = args["plateIndex"].get<int>();
    } else if (args.contains("index")) {
        del_idx = args["index"].get<int>();
    } else {
        throw Slic3r::RuntimeError("deletePlate requires plateIndex");
    }

    if (del_idx < 0 || del_idx >= static_cast<int>(plates.size())) {
        throw Slic3r::RuntimeError("Invalid plateIndex: " + std::to_string(del_idx));
    }

    double bed_width, bed_depth, bed_height;
    getBedDimensions(config, bed_width, bed_depth, bed_height);

    assignInstancesToPlates(model, plates, config);

    bool delete_objects = args.value("deleteObjects", false);
    size_t old_count = plates.size();
    size_t new_count = old_count - 1;

    auto* del_plate = plates[del_idx];
    auto del_instances = del_plate->objects_and_instances;

    // Move what stays before anything is removed: removal shifts the indices the plates refer to.
    const Slic3r::Vec3d parking = parking_origin(new_count, bed_width, bed_depth);
    shift_instances(model, parked_instances(model, plates, config), parking - parking_origin(old_count, bed_width, bed_depth));
    for (size_t i = 0; i < old_count; ++i)
        if (static_cast<int>(i) != del_idx)
            shift_instances(model, plates[i]->objects_and_instances,
                computePlateOrigin(static_cast<int>(i) > del_idx ? static_cast<int>(i) - 1 : static_cast<int>(i), new_count, bed_width, bed_depth) -
                computePlateOrigin(static_cast<int>(i), old_count, bed_width, bed_depth));

    if (delete_objects) {
        std::map<int, std::vector<int>> to_remove;
        for (const auto& pair : del_instances) {
            to_remove[pair.first].push_back(pair.second);
        }
        for (auto& [obj_idx, inst_indices] : to_remove) {
            if (obj_idx >= 0 && static_cast<size_t>(obj_idx) < model.objects.size()) {
                auto* obj = model.objects[obj_idx];
                std::sort(inst_indices.rbegin(), inst_indices.rend());
                for (int ii : inst_indices) {
                    if (ii >= 0 && static_cast<size_t>(ii) < obj->instances.size()) {
                        obj->delete_instance(ii);
                    }
                }
            }
        }
        for (int oi = static_cast<int>(model.objects.size()) - 1; oi >= 0; --oi) {
            if (model.objects[oi]->instances.empty()) {
                model.delete_object(oi);
            }
        }
    } else {
        // Like desktop, park the removed plate's objects in that slot, off the remaining plates.
        shift_instances(model, del_instances, parking - computePlateOrigin(del_idx, old_count, bed_width, bed_depth));
    }

    delete del_plate;
    plates.erase(plates.begin() + del_idx);
    for (size_t i = 0; i < plates.size(); ++i) {
        plates[i]->plate_index = static_cast<int>(i);
    }

    // Layer events are keyed by plate index: drop the removed plate's and move later ones down.
    std::map<int, Slic3r::CustomGCode::Info> layer_events;
    for (auto& [index, info] : model.plates_custom_gcodes)
        if (index != del_idx)
            layer_events.emplace(index > del_idx ? index - 1 : index, std::move(info));
    model.plates_custom_gcodes = std::move(layer_events);

    // The tower positions are kept per plate: drop the removed plate's before the others are fitted.
    for (const char* key : { "wipe_tower_x", "wipe_tower_y" })
        if (auto* positions = config.opt<Slic3r::ConfigOptionFloats>(key);
            positions && positions->values.size() > std::max<size_t>(1, del_idx))
            positions->values.erase(positions->values.begin() + del_idx);
    if (model.wipe_tower.positions.size() > static_cast<size_t>(del_idx))
        model.wipe_tower.positions.erase(model.wipe_tower.positions.begin() + del_idx);

    updateWipeTowerPosition(config, model, plates, -1);
    assignInstancesToPlates(model, plates, config);

    return listPlates(model, plates, config);
}

nlohmann::json setPlateConfig(
    const nlohmann::json& args,
    Slic3r::PlateDataPtrs& plates
) {
    int idx = -1;
    if (args.contains("plateIndex")) {
        idx = args["plateIndex"].get<int>();
    } else if (args.contains("index")) {
        idx = args["index"].get<int>();
    } else {
        throw Slic3r::RuntimeError("setPlateConfig requires plateIndex");
    }

    if (idx < 0 || idx >= static_cast<int>(plates.size())) {
        throw Slic3r::RuntimeError("Invalid plateIndex: " + std::to_string(idx));
    }

    auto* plate = plates[idx];
    if (args.contains("name") && args["name"].is_string()) {
        plate->plate_name = args["name"].get<std::string>();
    }
    if (args.contains("locked") && args["locked"].is_boolean()) {
        plate->locked = args["locked"].get<bool>();
    }
    if (args.contains("config") && args["config"].is_object()) {
        for (const auto& [k, v] : args["config"].items()) {
            std::string sval = v.is_string() ? v.get<std::string>() : v.dump();
            try {
                plate->config.set_deserialize_strict(k, sval);
            } catch (...) {}
        }
    }

    return nlohmann::json::object();
}

} // namespace OrcaEngine
