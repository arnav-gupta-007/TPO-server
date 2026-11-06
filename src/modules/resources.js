import { Router } from "express";
import { supabase, configured } from "../config/supabase.js";
import { requirePermission } from "../middleware/auth.js";
import { withDerivedDriveStatuses } from "./drive-status.js";
import { z } from "zod";

export const resources = Router();
const routes = { offers: "offers", "campus-drives": "campus_drives" };
const driveRead = (req, res, next) =>
  req.user?.role === "admin" ||
  req.user?.permissions?.some((value) =>
    ["drives:read", "drives:write", "recruitment:read"].includes(value),
  )
    ? next()
    : res.status(403).json({
        error: {
          code: "FORBIDDEN",
          message: "You do not have permission to perform this action.",
        },
      });
for (const [path, table] of Object.entries(routes))
  resources.get(
    `/${path}`,
    path === "campus-drives" ? driveRead : requirePermission(`${path}:read`),
    async (req, res, next) => {
      if (!configured) {
        return res.status(503).json({
          error: {
            code: "SERVICE_NOT_CONFIGURED",
            message: "Database connection is not configured.",
          },
        });
      }

      const selection =
        table === "offers"
          ? "*,organizations(name),students(id,full_name,scholar_number),campus_drives(title)"
          : "*,organizations(name),drive_registrations(id,attendance_status),drive_eligible_students(id,status),drive_course_eligibility(course_id,courses(name)),drive_batch_eligibility(batch)";

      let result = await supabase
        .from(table)
        .select(selection)
        .order("created_at", { ascending: false })
        .limit(table === "campus_drives" ? 1000 : 100);

      let eligibilitySchemaReady = true;

      // Fallback if drive_eligible_students relationship is unavailable
      if (
        table === "campus_drives" &&
        result.error &&
        /drive_eligible_students|relationship.*not found|schema cache/i.test(
          result.error.message || "",
        )
      ) {
        eligibilitySchemaReady = false;

        result = await supabase
          .from(table)
          .select(
            "*,organizations(name),drive_registrations(id,attendance_status),drive_course_eligibility(course_id,courses(name)),drive_batch_eligibility(batch)",
          )
          .order("created_at", { ascending: false })
          .limit(1000);
      }

      if (result.error) {
        return next(
          Object.assign(new Error(result.error.message || "Query failed"), {
            status: 400,
            code: eligibilitySchemaReady
              ? "QUERY_FAILED"
              : "RECRUITMENT_MIGRATION_REQUIRED",
          }),
        );
      }

      // Calculate derived status for every campus drive
      if (table === "campus_drives") {
        try {
          const drivesWithStatus = await withDerivedDriveStatuses(
            result.data || [],
          );

          return res.json({
            data: drivesWithStatus.map((drive) => ({
              ...drive,

              // Ensure derived status is available to frontend
              status: drive.status,
              derived_status: drive.derived_status,

              has_attendance: drive.has_attendance,
              passed_final_round: drive.passed_final_round,

              eligibility_schema_ready: eligibilitySchemaReady,
            })),
          });
        } catch (error) {
          return next(error);
        }
      }

      return res.json({
        data: result.data,
      });
    },
  );

resources.patch(
  "/offers/:id/status",
  requirePermission("offers:write"),
  async (req, res, next) => {
    if (!configured)
      return res.status(503).json({
        error: {
          code: "SERVICE_NOT_CONFIGURED",
          message: "Database connection is not configured.",
        },
      });
    const id = z.uuid().safeParse(req.params.id),
      body = z
        .object({
          status: z.enum(["pending", "accepted", "rejected", "withdrawn"]),
        })
        .safeParse(req.body);
    if (!id.success || !body.success)
      return res.status(422).json({
        error: {
          code: "VALIDATION_ERROR",
          message: "Choose a valid offer and status.",
        },
      });
    try {
      const { data, error } = await supabase
        .from("offers")
        .update({ status: body.data.status })
        .eq("id", id.data)
        .select(
          "*,organizations(name),students(id,full_name,scholar_number),campus_drives(title)",
        )
        .maybeSingle();
      if (error)
        return next(
          Object.assign(new Error("Could not save the offer status."), {
            status: 400,
            code: "OFFER_UPDATE_FAILED",
          }),
        );
      if (!data)
        return res
          .status(404)
          .json({ error: { code: "NOT_FOUND", message: "Offer not found." } });
      await supabase.from("audit_logs").insert({
        actor_id: req.user.id,
        action: "offer.status.updated",
        entity_type: "offer",
        entity_id: id.data,
        metadata: { status: body.data.status },
      });
      res.json({ data });
    } catch (error) {
      next(error);
    }
  },
);

const driveSchema = z
  .object({
    organization_id: z.uuid(),
    process_id: z.uuid().nullable().optional(),
    title: z.string().trim().min(2).max(180),
    purpose: z.string().trim().max(2000).nullable().optional(),
    role: z.string().trim().max(200).nullable().optional(),
    description: z.string().trim().max(10000).nullable().optional(),
    other_details: z.string().trim().max(5000).nullable().optional(),
    drive_date: z.iso.date().nullable().optional(),
    deadline: z.iso.date().nullable().optional(),
    registration_opens_at: z.iso.datetime().nullable().optional(),
    registration_closes_at: z.iso.datetime().nullable().optional(),
    package_lpa: z.number().min(0).nullable().optional(),
    compensation_details: z
      .object({
        employment_type: z.enum([
          "full_time",
          "internship",
          "apprenticeship",
          "contract",
          "other",
        ]),
        annual_ctc_lpa: z.number().min(0).nullable().optional(),
        fixed_pay_lpa: z.number().min(0).nullable().optional(),
        variable_pay_lpa: z.number().min(0).nullable().optional(),
        joining_bonus_inr: z.number().min(0).nullable().optional(),
        retention_bonus_inr: z.number().min(0).nullable().optional(),
        monthly_stipend_inr: z.number().min(0).nullable().optional(),
        internship_duration_months: z
          .number()
          .int()
          .min(1)
          .max(60)
          .nullable()
          .optional(),
        ppo_ctc_lpa: z.number().min(0).nullable().optional(),
        other_benefits: z.string().max(2000).nullable().optional(),
      })
      .nullable()
      .optional(),
    eligible_course_ids: z.array(z.uuid()).max(200).default([]),
    eligible_batches: z
      .array(z.number().int().min(1950).max(2100))
      .max(50)
      .default([]),
  })
  .refine(
    (value) =>
      !value.deadline ||
      (value.drive_date && value.deadline <= value.drive_date),
    {
      path: ["deadline"],
      message: "Set a drive date on or after the deadline.",
    },
  )
  .refine(
    (value) =>
      !value.registration_opens_at ||
      !value.registration_closes_at ||
      new Date(value.registration_opens_at) <
        new Date(value.registration_closes_at),
    {
      path: ["registration_closes_at"],
      message: "Registration must open before it closes.",
    },
  );

resources.get(
  "/campus-drives/options",
  requirePermission("drives:write"),
  async (req, res, next) => {
    if (!configured)
      return res.status(503).json({
        error: {
          code: "SERVICE_NOT_CONFIGURED",
          message: "Database connection is not configured.",
        },
      });
    const [courses, students] = await Promise.all([
      supabase
        .from("courses")
        .select("id,name,code,level,school,specializations")
        .eq("active", true)
        .order("level")
        .order("name"),
      supabase
        .from("students")
        .select("batch")
        .is("archived_at", null)
        .not("batch", "is", null)
        .limit(10000),
    ]);
    if (courses.error || students.error)
      return next(
        Object.assign(new Error("Could not load drive eligibility options."), {
          status: 400,
          code: "QUERY_FAILED",
        }),
      );
    const batches = [
      ...new Set(
        (students.data || [])
          .map((row) => Number(row.batch))
          .filter(Number.isInteger),
      ),
    ].sort((a, b) => a - b);
    res.json({ data: { courses: courses.data || [], batches } });
  },
);

const jdMimeTypes = [
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
];
resources.post(
  "/campus-drives/:id/job-description",
  requirePermission("drives:write"),
  async (req, res, next) => {
    if (!configured)
      return res.status(503).json({
        error: {
          code: "SERVICE_NOT_CONFIGURED",
          message: "Database connection is not configured.",
        },
      });
    const id = z.uuid().safeParse(req.params.id),
      body = z
        .object({
          file_name: z.string().trim().min(1).max(180),
          mime_type: z.enum(jdMimeTypes),
          content_base64: z.string().min(1).max(4_500_000),
        })
        .safeParse(req.body);
    if (!id.success || !body.success)
      return res.status(422).json({
        error: {
          code: "VALIDATION_ERROR",
          message: "Upload a PDF, DOC, or DOCX job description.",
        },
      });
    const safeName = body.data.file_name.replace(/[\\/\x00-\x1f]/g, "_"),
      extension = safeName.split(".").pop()?.toLowerCase();
    const allowedExtension = {
      "application/pdf": "pdf",
      "application/msword": "doc",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
        "docx",
    }[body.data.mime_type];
    if (extension !== allowedExtension)
      return res.status(422).json({
        error: {
          code: "INVALID_FILE_TYPE",
          message:
            "The selected file extension does not match its document type.",
        },
      });
    const fileBuffer = Buffer.from(body.data.content_base64, "base64");
    if (!fileBuffer.length || fileBuffer.length > 3_000_000)
      return res.status(413).json({
        error: {
          code: "FILE_TOO_LARGE",
          message: "Job descriptions must be 3 MB or smaller.",
        },
      });
    const { data: drive, error: driveError } = await supabase
      .from("campus_drives")
      .select("id,jd_file_path")
      .eq("id", id.data)
      .maybeSingle();
    if (driveError)
      return next(
        Object.assign(new Error("Could not load this campus drive."), {
          status: 400,
          code: "QUERY_FAILED",
        }),
      );
    if (!drive)
      return res.status(404).json({
        error: { code: "NOT_FOUND", message: "Campus drive was not found." },
      });
    const filePath = `${id.data}/${crypto.randomUUID()}.${allowedExtension}`,
      bucket = supabase.storage.from("campus-drive-documents");
    const { error: uploadError } = await bucket.upload(filePath, fileBuffer, {
      contentType: body.data.mime_type,
      upsert: false,
    });
    if (uploadError)
      return next(
        Object.assign(
          new Error(
            uploadError.message ||
              "Could not upload the job description. Apply migration 009 and retry.",
          ),
          { status: 400, code: "UPLOAD_FAILED" },
        ),
      );
    const { data, error: updateError } = await supabase
      .from("campus_drives")
      .update({
        jd_file_path: filePath,
        jd_file_name: safeName,
        jd_mime_type: body.data.mime_type,
      })
      .eq("id", id.data)
      .select("id,jd_file_name,jd_mime_type")
      .single();
    if (updateError) {
      await bucket.remove([filePath]);
      return next(
        Object.assign(
          new Error(
            updateError.message || "Could not save job description details.",
          ),
          { status: 400, code: "UPDATE_FAILED" },
        ),
      );
    }
    if (drive.jd_file_path) await bucket.remove([drive.jd_file_path]);
    await supabase.from("audit_logs").insert({
      actor_id: req.user.id,
      action: "campus_drive.job_description_uploaded",
      entity_type: "campus_drive",
      entity_id: id.data,
      metadata: { file_name: safeName },
    });
    res.json({ data });
  },
);

resources.get(
  "/campus-drives/:id/job-description",
  driveRead,
  async (req, res, next) => {
    if (!configured)
      return res.status(503).json({
        error: {
          code: "SERVICE_NOT_CONFIGURED",
          message: "Database connection is not configured.",
        },
      });
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success)
      return res.status(422).json({
        error: { code: "INVALID_ID", message: "Drive ID is invalid." },
      });
    const { data: drive, error } = await supabase
      .from("campus_drives")
      .select("jd_file_path,jd_file_name")
      .eq("id", id.data)
      .maybeSingle();
    if (error)
      return next(
        Object.assign(new Error("Could not load the job description."), {
          status: 400,
          code: "QUERY_FAILED",
        }),
      );
    if (!drive?.jd_file_path)
      return res.status(404).json({
        error: {
          code: "NOT_FOUND",
          message: "No job description has been uploaded for this drive.",
        },
      });
    const { data: signed, error: signedError } = await supabase.storage
      .from("campus-drive-documents")
      .createSignedUrl(drive.jd_file_path, 600, {
        download: drive.jd_file_name,
      });
    if (signedError)
      return next(
        Object.assign(
          new Error("Could not prepare a secure job description link."),
          { status: 400, code: "DOWNLOAD_FAILED" },
        ),
      );
    res.json({
      data: { url: signed.signedUrl, file_name: drive.jd_file_name },
    });
  },
);

resources.post(
  "/campus-drives",
  requirePermission("drives:write"),
  async (req, res, next) => {
    if (!configured)
      return res.status(503).json({
        error: {
          code: "SERVICE_NOT_CONFIGURED",
          message: "Database connection is not configured.",
        },
      });
    const parsed = driveSchema.safeParse(req.body);
    if (!parsed.success)
      return res.status(422).json({
        error: {
          code: "VALIDATION_ERROR",
          message: "Check the campus drive details.",
          details: parsed.error.issues.map((issue) => ({
            field: issue.path.join("."),
            message: issue.message,
          })),
        },
      });
    const { eligible_course_ids, eligible_batches, ...drive } = parsed.data;
    const { data, error } = await supabase
      .from("campus_drives")
      .insert(drive)
      .select("*,organizations(name),drive_registrations(id)")
      .single();
    if (error)
      return next(
        Object.assign(new Error("Could not create campus drive."), {
          status: 400,
          code: "CREATE_FAILED",
        }),
      );
    const [courseResult, batchResult] = await Promise.all([
      eligible_course_ids.length
        ? supabase.from("drive_course_eligibility").insert(
            eligible_course_ids.map((course_id) => ({
              drive_id: data.id,
              course_id,
            })),
          )
        : Promise.resolve({ error: null }),
      eligible_batches.length
        ? supabase
            .from("drive_batch_eligibility")
            .insert(
              eligible_batches.map((batch) => ({ drive_id: data.id, batch })),
            )
        : Promise.resolve({ error: null }),
    ]);
    if (courseResult.error || batchResult.error) {
      await supabase.from("campus_drives").delete().eq("id", data.id);
      return next(
        Object.assign(
          new Error("Could not save drive eligibility. No drive was created."),
          { status: 400, code: "ELIGIBILITY_SAVE_FAILED" },
        ),
      );
    }
    await supabase.from("audit_logs").insert({
      actor_id: req.user.id,
      action: "campus_drive.created",
      entity_type: "campus_drive",
      entity_id: data.id,
    });
    try {
      const [derived] = await withDerivedDriveStatuses([
        { ...data, drive_registrations: [] },
      ]);
      res
        .status(201)
        .json({ data: { ...derived, eligible_course_ids, eligible_batches } });
    } catch (error) {
      next(error);
    }
  },
);

const drivePatchSchema = z
  .object({
    title: z.string().trim().min(2).max(180).optional(),
    purpose: z.string().trim().max(2000).nullable().optional(),
    role: z.string().trim().max(200).nullable().optional(),
    description: z.string().trim().max(10000).nullable().optional(),
    other_details: z.string().trim().max(5000).nullable().optional(),
    drive_date: z.iso.date().nullable().optional(),
    package_lpa: z.number().min(0).nullable().optional(),
    compensation_details: driveSchema.shape.compensation_details,
  })
  .refine((value) => Object.keys(value).length > 0);

resources.delete(
  "/campus-drives/:id",
  requirePermission("drives:write"),
  async (req, res, next) => {
    if (!configured)
      return res.status(503).json({
        error: {
          code: "SERVICE_NOT_CONFIGURED",
          message: "Database connection is not configured.",
        },
      });
    const id = z.uuid().safeParse(req.params.id);
    if (!id.success)
      return res.status(422).json({
        error: { code: "INVALID_ID", message: "Drive ID is invalid." },
      });
    const { data, error } = await supabase.rpc("delete_campus_drive", {
      p_drive_id: id.data,
      p_actor_id: req.user.id,
    });
    if (error)
      return next(
        Object.assign(
          new Error(
            error.message ||
              "Could not delete campus drive and its recruitment data.",
          ),
          { status: 400, code: "DRIVE_DELETE_FAILED" },
        ),
      );
    if (data?.jd_file_path) {
      const { error: storageError } = await supabase.storage
        .from("campus-drive-documents")
        .remove([data.jd_file_path]);
      if (storageError)
        return next(
          Object.assign(
            new Error(
              "The drive and its recruitment data were deleted, but its private job description file could not be removed.",
            ),
            { status: 500, code: "DRIVE_FILE_CLEANUP_FAILED" },
          ),
        );
    }
    res.json({
      data: {
        drive_id: id.data,
        process_deleted: Boolean(data?.process_deleted),
      },
    });
  },
);

resources.patch(
  "/campus-drives/:id",
  requirePermission("drives:write"),
  async (req, res, next) => {
    if (!configured)
      return res.status(503).json({
        error: {
          code: "SERVICE_NOT_CONFIGURED",
          message: "Database connection is not configured.",
        },
      });
    const id = z.uuid().safeParse(req.params.id),
      body = drivePatchSchema.safeParse(req.body);
    if (!id.success || !body.success)
      return res.status(422).json({
        error: {
          code: "VALIDATION_ERROR",
          message: "Check the drive details.",
        },
      });
    const { data, error } = await supabase
      .from("campus_drives")
      .update(body.data)
      .eq("id", id.data)
      .select("*,organizations(name)")
      .maybeSingle();
    if (error)
      return next(
        Object.assign(
          new Error(error.message || "Could not update campus drive."),
          { status: 400, code: "UPDATE_FAILED" },
        ),
      );
    if (!data)
      return res.status(404).json({
        error: { code: "NOT_FOUND", message: "Campus drive was not found." },
      });
    const offerChanges = {};
    if (body.data.package_lpa !== undefined)
      offerChanges.ctc_lpa = body.data.package_lpa;
    if (body.data.role !== undefined) offerChanges.role = body.data.role;
    if (body.data.drive_date !== undefined)
      offerChanges.offered_on = body.data.drive_date;
    if (Object.keys(offerChanges).length) {
      const { error: offerError } = await supabase
        .from("offers")
        .update(offerChanges)
        .eq("drive_id", id.data);
      if (offerError)
        return next(
          Object.assign(
            new Error(
              "The drive was updated, but linked offers could not be synchronized.",
            ),
            { status: 500, code: "DRIVE_OFFER_SYNC_FAILED" },
          ),
        );
    }
    await supabase.from("audit_logs").insert({
      actor_id: req.user.id,
      action: "campus_drive.updated",
      entity_type: "campus_drive",
      entity_id: id.data,
      metadata: { changes: body.data },
    });
    try {
      const { data: registrations, error: registrationError } = await supabase
        .from("drive_registrations")
        .select("id,attendance_status")
        .eq("drive_id", id.data);
      if (registrationError)
        return next(
          Object.assign(
            new Error(
              "Drive details were saved, but its derived status could not be refreshed.",
            ),
            { status: 500, code: "DRIVE_STATUS_QUERY_FAILED" },
          ),
        );
      const [derived] = await withDerivedDriveStatuses([
        { ...data, drive_registrations: registrations || [] },
      ]);
      res.json({ data: derived });
    } catch (error) {
      next(error);
    }
  },
);
