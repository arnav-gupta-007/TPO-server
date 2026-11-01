import { Router } from "express";
import { supabase, configured } from "../config/supabase.js";
import { requirePermission } from "../middleware/auth.js";
import { withDerivedDriveStatuses } from "./drive-status.js";

export const analytics = Router();
const PAGE_SIZE = 10;
const STATUSES = [
  "placed_joined",
  "placed",
  "placed_not_joined",
  "placed_left",
  "not_placed",
  "withdrawn",
  "debarred",
];
const statusLabels = {
  placed_joined: "Placed & Joined",
  placed: "Placed",
  placed_not_joined: "Placed & Not Joined",
  placed_left: "Placed & Left",
  not_placed: "Not Placed",
  withdrawn: "Withdrawn",
  debarred: "Debarred",
};

async function fetchAll(table, selection, configure = (q) => q) {
  const rows = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await configure(
      supabase.from(table).select(selection),
    ).range(from, from + 999);
    if (error)
      throw Object.assign(new Error("Dashboard data query failed"), {
        status: 400,
        code: "QUERY_FAILED",
      });
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

function effectiveStatus(student, studentOffers) {
  const value = student.placement_status;
  if (student.barred_from_drives) return "debarred";
  if (value === "withdrawn" || value === "opted_out") return "withdrawn";
  if (value === "debarred") return value;
  if (studentOffers.some((offer) => offer.status === "accepted"))
    return "placed_joined";
  if (studentOffers.some((offer) => offer.status === "pending"))
    return "placed";
  if (studentOffers.some((offer) => offer.status === "rejected"))
    return "placed_not_joined";
  if (studentOffers.length) return "placed";
  return "not_placed";
}

function isPlaced(student, studentOffers) {
  return studentOffers.length > 0;
}

function normalizeEducationLevel(value) {
  const normalized = String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, "");
  if (["UG", "UNDERGRAD", "UNDERGRADUATE", "BACHELOR", "BACHELORS"].includes(normalized)) return "UG";
  if (["PG", "POSTGRAD", "POSTGRADUATE", "MASTER", "MASTERS"].includes(normalized)) return "PG";
  return normalized;
}

function eligibleForPlacement(student, studentOffers) {
  return (
    student.eligibility_status === "eligible" &&
    !student.barred_from_drives &&
    !["withdrawn", "opted_out", "debarred"].includes(student.placement_status)
  );
}

analytics.get(
  "/dashboard",
  requirePermission("analytics:read"),
  requirePermission("students:read"),
  async (req, res, next) => {
    try {
      if (!configured) {
        return res.status(503).json({
          error: {
            code: "SERVICE_NOT_CONFIGURED",
            message: "Database connection is not configured.",
          },
        });
      }

      const [allStudents, allOffers, organizations, allCourses, allDrives] =
        await Promise.all([
          fetchAll(
            "students",
            "id,full_name,scholar_number,email,phone,batch,specialization,cgpa,eligibility_status,placement_status,barred_from_drives,course_id,courses(name,school,level)",
            (q) => q.is("archived_at", null),
          ),
          fetchAll(
            "offers",
            "id,student_id,organization_id,offer_type,status,ctc_lpa,joining_status,created_at,organizations(name)",
          ),
          fetchAll("organizations", "id,name,highest_package_lpa", (q) =>
            q.is("archived_at", null),
          ),
          fetchAll("courses", "id,name,code,school,level,active", (q) =>
            q.order("name"),
          ),
          fetchAll(
            "campus_drives",
            "id,process_id,organization_id,package_lpa,drive_date,drive_registrations(id,attendance_status)",
          ),
        ]);

      const derivedDrives = await withDerivedDriveStatuses(allDrives);
      const activeDriveCount = derivedDrives.filter(
        (drive) => drive.derived_status === "active",
      ).length;

      const term = String(req.query.search || "")
        .trim()
        .toLocaleLowerCase();
      const school = String(req.query.school || "");
      const courseId = String(req.query.courseId || "");
      const companyId = String(req.query.companyId || "");
      const hasOffer = String(req.query.hasOffer || "");
      const level = String(req.query.level || "");
      const status = String(req.query.status || "");
      const batch = String(req.query.batch || "");

      const companyById = new Map(organizations.map((x) => [x.id, x]));
      const courseById = new Map(
        allCourses.map((course) => [course.id, course]),
      );

      const courseFor = (student) =>
        courseById.get(student.course_id) || student.courses || {};

      const offersByStudent = new Map();

      for (const offer of allOffers) {
        const items = offersByStudent.get(offer.student_id) || [];
        items.push(offer);
        offersByStudent.set(offer.student_id, items);
      }

      const studentById = new Map(allStudents.map((x) => [x.id, x]));

      let view = allStudents.filter((student) => {
        const studentOffers = offersByStudent.get(student.id) || [];
        const matchesCompany =
          !companyId ||
          studentOffers.some((o) => o.organization_id === companyId);

        const studentStatus = effectiveStatus(student, studentOffers);

        const matchesSearch =
          !term ||
          `${student.full_name || ""} ${student.scholar_number || ""} ${student.phone || ""} ${student.email || ""} ${studentOffers.map((o) => o.organizations?.name || companyById.get(o.organization_id)?.name || "").join(" ")}`
            .toLocaleLowerCase()
            .includes(term);

        const course = courseFor(student);

        return (
          (!school || course.school === school) &&
          (!courseId || student.course_id === courseId) &&
          (!level || course.level === level) &&
          (!batch || String(student.batch || "") === batch) &&
          (!companyId || matchesCompany) &&
          (!hasOffer ||
            (hasOffer === "yes"
              ? studentOffers.length > 0
              : studentOffers.length === 0)) &&
          (!status || studentStatus === status) &&
          matchesSearch
        );
      });

      const direction = req.query.direction === "desc" ? -1 : 1;

      view.sort(
        (a, b) =>
          direction *
          String(a.scholar_number || "").localeCompare(
            String(b.scholar_number || ""),
            undefined,
            { numeric: true, sensitivity: "base" },
          ),
      );

      const total = view.length;
      const page = Math.max(1, Number(req.query.page) || 1);
      const exportAll = String(req.query.export || "") === "true";

      const visible = exportAll
        ? view
        : view.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

      const viewIds = new Set(view.map((s) => s.id));
      const viewOffers = allOffers.filter((o) => viewIds.has(o.student_id));

      const offerMap = new Map();

      for (const offer of viewOffers) {
        const list = offerMap.get(offer.student_id) || [];
        list.push(offer);
        offerMap.set(offer.student_id, list);
      }

      const statuses = Object.fromEntries(STATUSES.map((s) => [s, 0]));

      for (const student of view) {
        const studentOffers = offerMap.get(student.id) || [];
        statuses[effectiveStatus(student, studentOffers)]++;
      }

      const placedCount = view.filter((student) =>
        isPlaced(student, offerMap.get(student.id) || []),
      ).length;

      const eligibleStudents = view.filter((s) =>
        eligibleForPlacement(s, offerMap.get(s.id) || []),
      );

      const eligibleCount = eligibleStudents.length;

      const eligiblePlacedCount = eligibleStudents.filter((s) =>
        isPlaced(s, offerMap.get(s.id) || []),
      ).length;

      const highestPerStudent = new Map();

      for (const offer of viewOffers) {
        if (offer.ctc_lpa == null) continue;

        const ctc = Number(offer.ctc_lpa);
        if (!Number.isFinite(ctc)) continue;

        const prior = highestPerStudent.get(offer.student_id);

        if (!prior || ctc > prior.ctc_lpa) {
          highestPerStudent.set(offer.student_id, {
            ctc_lpa: ctc,
            organizationName:
              offer.organizations?.name ||
              companyById.get(offer.organization_id)?.name ||
              "—",
          });
        }
      }

      const packageGroups = {
        UG: [],
        PG: [],
        Unclassified: [],
      };

      for (const student of view) {
        const level = courseFor(student).level;
        const group = ["UG", "PG"].includes(level) ? level : "Unclassified";

        if (!isPlaced(student, offerMap.get(student.id) || [])) continue;

        const top = highestPerStudent.get(student.id);

        packageGroups[group].push({
          studentId: student.id,
          ctc_lpa: top?.ctc_lpa ?? null,
          organizationName: top?.organizationName ?? null,
          name: student.full_name,
        });
      }

      const packageSummary = Object.fromEntries(
        ["UG", "PG", "Unclassified"].map((group) => {
          const entries = packageGroups[group];

          const priced = entries
            .filter((item) => item.ctc_lpa !== null)
            .sort((a, b) => b.ctc_lpa - a.ctc_lpa);

          return [
            group,
            {
              studentsPlaced: entries.length,
              highestPackage: priced[0]?.ctc_lpa ?? null,
              highestStudent: priced[0]?.name ?? null,
              highestOrganization: priced[0]?.organizationName ?? null,
              averagePackage: priced.length
                ? priced.reduce((sum, x) => sum + x.ctc_lpa, 0) / priced.length
                : null,
            },
          ];
        }),
      );

      const schools = new Map();

      for (const course of allCourses) {
        if (
          course.school &&
          (!school || course.school === school) &&
          (!courseId || course.id === courseId) &&
          (!level || course.level === level)
        ) {
          schools.set(
            course.school,
            schools.get(course.school) || {
              school: course.school,
              total: 0,
              placed: 0,
              eligible: 0,
              eligiblePlaced: 0,
            },
          );
        }
      }

      for (const student of view) {
        const key = courseFor(student).school || "Unspecified";

        const record = schools.get(key) || {
          school: key,
          total: 0,
          placed: 0,
          eligible: 0,
          eligiblePlaced: 0,
        };

        const studentOffers = offerMap.get(student.id) || [];
        const placed = isPlaced(student, studentOffers);

        record.total++;

        if (placed) record.placed++;

        if (eligibleForPlacement(student, studentOffers)) {
          record.eligible++;
          if (placed) record.eligiblePlaced++;
        }

        schools.set(key, record);
      }

      const orgHighest = new Map();

      for (const organization of organizations) {
        const value =
          organization.highest_package_lpa == null
            ? NaN
            : Number(organization.highest_package_lpa);

        if (Number.isFinite(value)) {
          orgHighest.set(organization.id, {
            organization: organization.name,
            package: value,
            fromOffer: false,
          });
        }
      }

      const includeOrganizationPackage = (organizationId, value, name) => {
        const packageValue = value == null ? NaN : Number(value);
        if (!organizationId || !Number.isFinite(packageValue)) return;
        const current = orgHighest.get(organizationId);
        if (!current || packageValue > current.package) {
          orgHighest.set(organizationId, {
            organization: name || companyById.get(organizationId)?.name || "—",
            package: packageValue,
            fromOffer: true,
          });
        }
      };

      for (const drive of allDrives) {
        includeOrganizationPackage(drive.organization_id, drive.package_lpa);
      }
      for (const offer of allOffers) {
        includeOrganizationPackage(
          offer.organization_id,
          offer.ctc_lpa,
          offer.organizations?.name,
        );
      }

      const orgPackages = [...orgHighest.values()].sort(
        (a, b) => b.package - a.package,
      );
      const averageOrganizationPackage = orgPackages.length
        ? orgPackages.reduce((sum, item) => sum + item.package, 0) /
          orgPackages.length
        : null;

      const rows = visible.map((student, index) => {
        const studentOffers = offerMap.get(student.id) || [];
        const top = highestPerStudent.get(student.id);
        const course = courseFor(student);

        return {
          id: student.id,
          courseId: student.course_id,
          serial: (exportAll ? 0 : (page - 1) * PAGE_SIZE) + index + 1,
          scholarNumber: student.scholar_number,
          name: student.full_name,
          phone: student.phone,
          email: student.email,
          batch: student.batch,
          cgpa: student.cgpa,
          course: course.name || "—",
          specialization: student.specialization || "—",
          school: course.school || "—",
          level: course.level || "—",
          status: statusLabels[effectiveStatus(student, studentOffers)],
          statusKey: effectiveStatus(student, studentOffers),
          offerCount: studentOffers.length,
          highestOffer: top?.ctc_lpa ?? null,
          highestOfferCompany: top?.organizationName ?? null,
          joined: studentOffers.some((offer) => offer.status === "accepted"),
          barredFromDrives: Boolean(student.barred_from_drives),
        };
      });

      const recentOffers = [...viewOffers]
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
        .slice(0, 4)
        .map((o) => ({
          id: o.id,
          ctcLpa: o.ctc_lpa,
          offerType: o.offer_type,
          status: o.status,
          organizationName:
            o.organizations?.name || companyById.get(o.organization_id)?.name,
          studentName: studentById.get(o.student_id)?.full_name,
        }));

      // --------------------------------------------------
      // UPCOMING DRIVES: only drives with derived_status upcoming
      // --------------------------------------------------

      // 1. Fetch ALL campus drives (no limit of 4)
      const { data: drives, error: drivesError } = await supabase
        .from("campus_drives")
        .select(
          "id,process_id,title,role,drive_date,organizations(name),drive_registrations(id,attendance_status)",
        )
        .order("drive_date", { ascending: true });

      if (drivesError) {
        throw Object.assign(new Error("Drive query failed"), {
          status: 400,
          code: "QUERY_FAILED",
        });
      }

      // 2. Calculate derived status for ALL drives
      const drivesWithStatus = await withDerivedDriveStatuses(drives || []);

      // 3. Keep only upcoming drives
      const upcomingDrives = drivesWithStatus
        .filter((drive) => drive.derived_status === "upcoming")

        // 4. Sort by drive date
        .sort((a, b) =>
          String(a.drive_date || "").localeCompare(String(b.drive_date || "")),
        );

      // 5. Return only 4 upcoming drives
      const upcomingWithStatus = upcomingDrives.slice(0, 4);

      const orgFiltered = companyId
        ? orgPackages.filter(
            (x) => x.organization === companyById.get(companyId)?.name,
          )
        : orgPackages;

      const bestCtc = [...highestPerStudent.values()].map((x) => x.ctc_lpa);
      const pricedOfferCtcs = viewOffers
        .map((offer) => (offer.ctc_lpa == null ? NaN : Number(offer.ctc_lpa)))
        .filter(Number.isFinite);
      const packageHighest = bestCtc.length ? Math.max(...bestCtc) : null;

      const response = {
        metrics: {
          totalStudents: total,
          eligibleStudents: eligibleCount,
          placedStudents: placedCount,
          placementRate: eligibleCount
            ? Math.round((eligiblePlacedCount / eligibleCount) * 100)
            : 0,
          joined: statuses.placed_joined,
          notJoined: statuses.placed_not_joined,
          left: statuses.placed_left,
          notPlaced: statuses.not_placed,
          withdrawn: statuses.withdrawn,
          debarred: statuses.debarred,
          barredFromDrives: view.filter((s) => s.barred_from_drives).length,
          totalOffers: viewOffers.length,
          declinedStudents: new Set(
            viewOffers
              .filter((offer) => offer.status === "rejected")
              .map((offer) => offer.student_id),
          ).size,
          highestPackageOffered: orgFiltered[0]?.package ?? null,
          highestPackageOrganization: orgFiltered[0]?.organization ?? null,
          highestCtc: packageHighest,
          averageCtc: pricedOfferCtcs.length
            ? pricedOfferCtcs.reduce((sum, value) => sum + value, 0) /
              pricedOfferCtcs.length
            : null,
          averagePackageCtc: averageOrganizationPackage,
          activeDrives: activeDriveCount,
        },

        packageSummary,

        organizationPackages: orgFiltered.slice(0, 5),

        organizationPackageExtraCount: Math.max(0, orgFiltered.length - 5),

        schoolStats: [...schools.values()]
          .map((x) => ({
            ...x,
            placementRate: x.total
              ? Math.round((x.placed / x.total) * 100)
              : 0,
          }))
          .sort((a, b) => a.school.localeCompare(b.school)),

        statusBreakdown: STATUSES.map((key) => ({
          key,
          label: statusLabels[key],
          count: statuses[key],
        })),

        levelComparison: ["UG", "PG", "Unclassified"].map((key) => {
          const levelStudents = view.filter((s) => {
            const value = normalizeEducationLevel(courseFor(s).level);
            return key === "Unclassified"
              ? !["UG", "PG"].includes(value)
              : value === key;
          });

          return {
            level: key,
            placed: levelStudents.filter((s) =>
              isPlaced(s, offerMap.get(s.id) || []),
            ).length,
            total: levelStudents.length,
          };
        }),

        studentPreview: {
          items: rows,
          page: exportAll ? 1 : page,
          pages: Math.max(1, Math.ceil(total / PAGE_SIZE)),
          total,
          pageSize: PAGE_SIZE,
        },

        filterOptions: {
          schools: [
            ...new Set(
              allCourses.map((course) => course.school).filter(Boolean),
            ),
          ].sort(),
          courses: allCourses
            .map(({ id, name, school, level, active }) => ({
              id,
              name,
              school,
              level,
              active,
            }))
            .sort((a, b) => a.name.localeCompare(b.name)),
          companies: organizations
            .map((o) => ({ id: o.id, name: o.name }))
            .sort((a, b) => a.name.localeCompare(b.name)),
          batches: [
            ...new Set(
              allStudents
                .map((student) => String(student.batch || "").trim())
                .filter(Boolean),
            ),
          ].sort((a, b) =>
            a.localeCompare(b, undefined, {
              numeric: true,
              sensitivity: "base",
            }),
          ),
          statuses: STATUSES.map((key) => ({
            key,
            label: statusLabels[key],
          })),
        },

        placementTrend: [],

        recentOffers,

        upcomingDrives: upcomingWithStatus.map((x) => ({
          id: x.id,
          date: x.drive_date,
          role: x.role || x.title,
          status: x.status,
          derived_status: x.derived_status,
          has_attendance: x.has_attendance,
          passed_final_round: x.passed_final_round,
          organizationName: x.organizations?.name,
          registeredCount: x.drive_registrations?.length || 0,
        })),
      };

      if (exportAll) {
        await supabase.from("audit_logs").insert({
          actor_id: req.user.id,
          action: "student.exported",
          entity_type: "student",
          metadata: {
            count: rows.length,
            format: String(req.query.format || "csv"),
          },
        });
      }

      return res.json({ data: response });
    } catch (error) {
      return next(error);
    }
  },
);

analytics.get(
  "/course-summary",
  requirePermission("students:read"),
  async (req, res, next) => {
    try {
      if (!configured)
        return res.status(503).json({
          error: {
            code: "SERVICE_NOT_CONFIGURED",
            message: "Database connection is not configured.",
          },
        });
      const [students, offers, catalogResult] = await Promise.all([
        fetchAll(
          "students",
          "id,full_name,scholar_number,eligibility_status,placement_status,barred_from_drives,course_id,specialization,courses(name,school,level)",
          (q) => q.is("archived_at", null),
        ),
        fetchAll("offers", "id,student_id,ctc_lpa,status"),
        (async () => {
          let result = await supabase
            .from("courses")
            .select("id,name,code,school,level,specializations")
            .eq("active", true)
            .order("level")
            .order("name");
          if (
            result.error &&
            (result.error.code === "42703" ||
              result.error.code === "PGRST204" ||
              /specializations.*(does not exist|schema cache)|column.*specializations/i.test(
                result.error.message || "",
              ))
          ) {
            result = await supabase
              .from("courses")
              .select("id,name,code,school,level")
              .eq("active", true)
              .order("level")
              .order("name");
            result.data = (result.data || []).map((course) => ({
              ...course,
              specializations: [],
            }));
          }
          return result;
        })(),
      ]);
      if (catalogResult.error)
        throw Object.assign(new Error("Could not load the course catalog."), {
          status: 400,
          code: "COURSE_CATALOG_FAILED",
        });
      const courses = catalogResult.data || [];
      const term = String(req.query.search || "")
          .trim()
          .toLocaleLowerCase(),
        level = String(req.query.level || ""),
        school = String(req.query.school || ""),
        courseId = String(req.query.courseId || ""),
        specializationFilter = String(req.query.specialization || ""),
        groupByCourse = String(req.query.groupByCourse || "true") !== "false";
      const offersByStudent = new Map();
      for (const offer of offers) {
        const values = offersByStudent.get(offer.student_id) || [];
        values.push(offer);
        offersByStudent.set(offer.student_id, values);
      }
      const catalogById = new Map(courses.map((course) => [course.id, course]));
      const matchesCatalogFilters = (course) =>
        (!level || course.level === level) &&
        (!school || course.school === school) &&
        (!courseId || course.id === courseId) &&
        (!specializationFilter ||
          (course.specializations || []).includes(specializationFilter)) &&
        (!term ||
          `${course.name} ${(course.specializations || []).join(" ")}`
            .toLocaleLowerCase()
            .includes(term));
      const filtered = students.filter((student) => {
        const catalogCourse = catalogById.get(student.course_id),
          course = catalogCourse?.name || student.courses?.name || "Unassigned",
          specialization = student.specialization || "Unspecified";
        return (
          (!level ||
            (catalogCourse?.level || student.courses?.level) === level) &&
          (!school ||
            (catalogCourse?.school || student.courses?.school) === school) &&
          (!courseId || student.course_id === courseId) &&
          (!specializationFilter || specialization === specializationFilter) &&
          (!term ||
            `${course} ${specialization} ${(catalogCourse?.specializations || []).join(" ")}`
              .toLocaleLowerCase()
              .includes(term))
        );
      });
      const groups = new Map();
      const makeRow = (
        courseIdValue,
        course,
        specialization,
        educationLevel,
      ) => ({
        courseId: courseIdValue || null,
        course,
        specialization: groupByCourse
          ? specializationFilter || "All specializations"
          : specialization,
        level: educationLevel || "Unspecified",
        totalStudents: 0,
        eligibleStudents: 0,
        eligiblePlacedStudents: 0,
        placedStudents: 0,
        placementPercentage: 0,
        joinedStudents: 0,
        notJoinedStudents: 0,
        leftStudents: 0,
        notPlacedStudents: 0,
        withdrawnStudents: 0,
        debarredStudents: 0,
        totalOffers: 0,
        highestCtc: null,
        averageCtc: null,
        _pricedStudentCount: 0,
        _ctcTotal: 0,
      });
      for (const student of filtered) {
        const catalogCourse = catalogById.get(student.course_id),
          course = catalogCourse?.name || student.courses?.name || "Unassigned",
          specialization = student.specialization || "Unspecified",
          educationLevel =
            catalogCourse?.level || student.courses?.level || "Unspecified";
        const key = groupByCourse
          ? `course:${student.course_id || course}`
          : `${student.course_id || course}\u0000${specialization}`;
        let row = groups.get(key);
        if (!row) {
          row = makeRow(
            student.course_id,
            course,
            specialization,
            educationLevel,
          );
          groups.set(key, row);
        }
        row.totalStudents++;
        const studentOffers = offersByStudent.get(student.id) || [],
          status = effectiveStatus(student, studentOffers);
        const isEligible =
          student.eligibility_status === "eligible" &&
          status !== "withdrawn" &&
          status !== "debarred";
        if (isEligible) row.eligibleStudents++;
        const placed = isPlaced(student, studentOffers);
        if (isEligible && placed) row.eligiblePlacedStudents++;
        if (placed) row.placedStudents++;
        row.totalOffers += studentOffers.length;
        if (status === "placed_joined") row.joinedStudents++;
        if (status === "placed_not_joined") row.notJoinedStudents++;
        if (status === "placed_left") row.leftStudents++;
        if (status === "not_placed") row.notPlacedStudents++;
        if (status === "withdrawn") row.withdrawnStudents++;
        if (status === "debarred") row.debarredStudents++;
        const priced = studentOffers
            .filter(
              (offer) => offer.ctc_lpa !== null && offer.ctc_lpa !== undefined,
            )
            .map((offer) => Number(offer.ctc_lpa))
            .filter(Number.isFinite),
          highest = priced.length ? Math.max(...priced) : null;
        if (highest !== null) {
          row.highestCtc =
            row.highestCtc === null
              ? highest
              : Math.max(row.highestCtc, highest);
          row._ctcTotal += highest;
          row._pricedStudentCount++;
        }
      }
      for (const course of courses.filter(matchesCatalogFilters)) {
        if (groupByCourse) {
          const key = `course:${course.id}`;
          if (!groups.has(key))
            groups.set(
              key,
              makeRow(
                course.id,
                course.name,
                "All specializations",
                course.level,
              ),
            );
        } else {
          const specializations = (course.specializations || []).length
            ? course.specializations
            : ["Unspecified"];
          for (const specialization of specializations) {
            const key = `${course.id}\u0000${specialization}`;
            if (!groups.has(key))
              groups.set(
                key,
                makeRow(course.id, course.name, specialization, course.level),
              );
          }
        }
      }
      const rows = [...groups.values()]
        .map((row) => ({
          ...row,
          placementPercentage: row.eligibleStudents
            ? (row.eligiblePlacedStudents / row.eligibleStudents) * 100
            : 0,
          averageCtc: row._pricedStudentCount
            ? row._ctcTotal / row._pricedStudentCount
            : null,
        }))
        .sort(
          (a, b) =>
            a.course.localeCompare(b.course) ||
            a.specialization.localeCompare(b.specialization),
        );
      const summary = rows.reduce(
        (total, row) => {
          for (const key of [
            "totalStudents",
            "eligibleStudents",
            "eligiblePlacedStudents",
            "placedStudents",
            "joinedStudents",
            "notJoinedStudents",
            "leftStudents",
            "notPlacedStudents",
            "withdrawnStudents",
            "debarredStudents",
            "totalOffers",
          ])
            total[key] += row[key];
          if (row.highestCtc !== null)
            total.highestCtc =
              total.highestCtc === null
                ? row.highestCtc
                : Math.max(total.highestCtc, row.highestCtc);
          total._ctcTotal +=
            row.averageCtc === null
              ? 0
              : row.averageCtc * row._pricedStudentCount;
          total._pricedStudentCount += row._pricedStudentCount;
          return total;
        },
        {
          totalStudents: 0,
          eligibleStudents: 0,
          eligiblePlacedStudents: 0,
          placedStudents: 0,
          joinedStudents: 0,
          notJoinedStudents: 0,
          leftStudents: 0,
          notPlacedStudents: 0,
          withdrawnStudents: 0,
          debarredStudents: 0,
          totalOffers: 0,
          highestCtc: null,
          _ctcTotal: 0,
          _pricedStudentCount: 0,
        },
      );
      summary.placementPercentage = summary.eligibleStudents
        ? (summary.eligiblePlacedStudents / summary.eligibleStudents) * 100
        : 0;
      summary.averageCtc = summary._pricedStudentCount
        ? summary._ctcTotal / summary._pricedStudentCount
        : null;
      delete summary._ctcTotal;
      delete summary._pricedStudentCount;
      const filters = {
        schools: [
          ...new Set(courses.map((course) => course.school).filter(Boolean)),
        ].sort((a, b) => a.localeCompare(b)),
        courses: courses.map(
          ({ id, name, code, school, level, specializations }) => ({
            id,
            name,
            code,
            school,
            level,
            specializations: specializations || [],
          }),
        ),
      };
      res.json({
        data: {
          rows: rows.map(({ _ctcTotal, _pricedStudentCount, ...row }) => row),
          summary,
          totalRows: rows.length,
          filters,
        },
      });
    } catch (error) {
      next(
        Object.assign(error, {
          status: error.status || 400,
          code: error.code || "COURSE_SUMMARY_FAILED",
        }),
      );
    }
  },
);

analytics.get(
  "/report",
  requirePermission("analytics:read"),
  requirePermission("students:read"),
  async (req, res, next) => {
    try {
      if (!configured)
        return res.status(503).json({
          error: {
            code: "SERVICE_NOT_CONFIGURED",
            message: "Database connection is not configured.",
          },
        });
      const [students, offers, processes, progress, courses] =
        await Promise.all([
          fetchAll(
            "students",
            "id,full_name,scholar_number,batch,eligibility_status,placement_status,course_id,courses(name,school,level)",
            (q) => q.is("archived_at", null),
          ),
          fetchAll(
            "offers",
            "id,student_id,organization_id,drive_id,ctc_lpa,status,joining_status,created_at,organizations(name)",
          ),
          fetchAll("recruitment_processes", "id,status"),
          fetchAll("recruitment_progress", "id,student_id,status"),
          fetchAll("courses", "id,name,school,level,active", (q) =>
            q.order("name"),
          ),
        ]);
      const batch = String(req.query.batch || ""),
        level = String(req.query.level || ""),
        school = String(req.query.school || ""),
        from = String(req.query.from || ""),
        to = String(req.query.to || "");
      const courseById = new Map(courses.map((course) => [course.id, course])),
        courseFor = (student) =>
          courseById.get(student.course_id) || student.courses || {};
      const cohort = students.filter((s) => {
        const course = courseFor(s);
        return (
          (!batch || String(s.batch) === batch) &&
          (!level || course.level === level) &&
          (!school || course.school === school)
        );
      });
      const offersByStudent = new Map();
      for (const offer of offers) {
        const rows = offersByStudent.get(offer.student_id) || [];
        rows.push(offer);
        offersByStudent.set(offer.student_id, rows);
      }
      const eligibleCohort = cohort.filter((student) =>
        eligibleForPlacement(student, offersByStudent.get(student.id) || []),
      );
      const cohortIds = new Set(cohort.map((s) => s.id));
      const cohortById = new Map(cohort.map((s) => [s.id, s]));
      const dates = offers.filter(
        (o) =>
          (!from || o.created_at >= new Date(from).toISOString()) &&
          (!to ||
            o.created_at <
              new Date(new Date(to).getTime() + 86400000).toISOString()),
      );
      const relevantOffers = dates.filter((o) => cohortIds.has(o.student_id));
      const perStudent = new Map();
      const placedOffers = relevantOffers;
      for (const offer of placedOffers) {
        const amount = offer.ctc_lpa == null ? null : Number(offer.ctc_lpa),
          student = cohortById.get(offer.student_id),
          current = perStudent.get(offer.student_id) || {
            highest: null,
            organization: null,
            offers: 0,
            student: student?.full_name || "—",
          };
        current.offers++;
        if (
          amount !== null &&
          Number.isFinite(amount) &&
          (current.highest === null || amount > current.highest)
        ) {
          current.highest = amount;
          current.organization = offer.organizations?.name || "—";
        }
        perStudent.set(offer.student_id, current);
      }
      const placed = perStudent.size,
        eligiblePlaced = eligibleCohort.filter((student) =>
          perStudent.has(student.id),
        ).length,
        priced = [...perStudent.values()].filter((x) => x.highest !== null);
      const monthly = new Map();
      for (const offer of relevantOffers) {
        const key = offer.created_at.slice(0, 7),
          entry = monthly.get(key) || {
            month: key,
            offers: 0,
            students: new Set(),
          };
        entry.offers++;
        entry.students.add(offer.student_id);
        monthly.set(key, entry);
      }
      const courseMap = new Map();
      for (const student of cohort) {
        const course = courseFor(student),
          key = student.course_id || course.name || "Unassigned",
          row = courseMap.get(key) || {
            courseId: student.course_id || null,
            course: course.name || "Unassigned",
            total: 0,
            placed: 0,
            eligible: 0,
            eligiblePlaced: 0,
          };
        const isEligible = eligibleForPlacement(
          student,
          offersByStudent.get(student.id) || [],
        );
        row.total++;
        if (isEligible) row.eligible++;
        if (perStudent.has(student.id)) {
          row.placed++;
          if (isEligible) row.eligiblePlaced++;
        }
        courseMap.set(key, row);
      }
      for (const course of courses) {
        if (
          !course.active ||
          (level && course.level !== level) ||
          (school && course.school !== school)
        )
          continue;
        const row = courseMap.get(course.id) || {
          courseId: course.id,
          course: course.name,
          total: 0,
          placed: 0,
          eligible: 0,
          eligiblePlaced: 0,
        };
        courseMap.set(course.id, row);
      }
      const organizationMap = new Map();
      for (const offer of relevantOffers) {
        const key = offer.organizations?.name || "Unknown";
        organizationMap.set(key, (organizationMap.get(key) || 0) + 1);
      }
      const statusCounts = Object.fromEntries(
        ["planning", "active", "completed", "cancelled"].map((k) => [
          k,
          processes.filter((p) => p.status === k).length,
        ]),
      );
      // Keep the candidate pipeline chart in sync with the selected cohort filters.
      const cohortProgress = progress.filter((row) =>
        cohortIds.has(row.student_id),
      );
      const progressCounts = Object.fromEntries(
        ["pending", "selected", "rejected", "withdrawn"].map((k) => [
          k,
          cohortProgress.filter((p) => p.status === k).length,
        ]),
      );
      const selectedCandidates = new Set(
        relevantOffers
          .filter((offer) => offer.drive_id)
          .map((offer) => offer.student_id),
      ).size;
      const joinedStudents = new Set(
        relevantOffers
          .filter((offer) => offer.status === "accepted")
          .map((offer) => offer.student_id),
      ).size;
      res.json({
        data: {
          filters: {
            batches: [...new Set(students.map((s) => s.batch))].sort(
              (a, b) => b - a,
            ),
            schools: [
              ...new Set(
                courses.map((course) => course.school).filter(Boolean),
              ),
            ].sort(),
            levels: ["UG", "PG"],
          },
          summary: {
            totalStudents: cohort.length,
            eligibleStudents: eligibleCohort.length,
            eligiblePlacedStudents: eligiblePlaced,
            placedStudents: placed,
            joinedStudents,
            placementRate: eligibleCohort.length
              ? Math.round((eligiblePlaced / eligibleCohort.length) * 100)
              : 0,
            totalOffers: relevantOffers.length,
            averageCtc: priced.length
              ? priced.reduce((sum, x) => sum + x.highest, 0) / priced.length
              : null,
            highestCtc: priced.length
              ? Math.max(...priced.map((x) => x.highest))
              : null,
            activeProcesses: statusCounts.active || 0,
            selectedCandidates,
          },
          monthlyTrend: [...monthly.values()]
            .sort((a, b) => a.month.localeCompare(b.month))
            .map((x) => ({
              month: x.month,
              offers: x.offers,
              students: x.students.size,
            })),
          courseBreakdown: [...courseMap.values()]
            .map((x) => ({
              ...x,
              placementRate: x.eligible
                ? Math.round((x.eligiblePlaced / x.eligible) * 100)
                : 0,
            }))
            .sort(
              (a, b) => b.total - a.total || a.course.localeCompare(b.course),
            ),
          organizationBreakdown: [...organizationMap.entries()]
            .map(([organization, offers]) => ({ organization, offers }))
            .sort((a, b) => b.offers - a.offers)
            .slice(0, 8),
          processStatus: statusCounts,
          candidateProgress: progressCounts,
          topPackages: priced
            .sort((a, b) => b.highest - a.highest)
            .slice(0, 8)
            .map((x, index) => ({ rank: index + 1, ...x })),
        },
      });
    } catch (error) {
      next(
        Object.assign(error, {
          status: error.status || 400,
          code: error.code || "REPORT_FAILED",
        }),
      );
    }
  },
);
