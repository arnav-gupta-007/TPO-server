import { supabase } from "../config/supabase.js";

export async function withDerivedDriveStatuses(drives) {
  if (!drives.length) return [];
  const processIds = [
    ...new Set(drives.map((drive) => drive.process_id).filter(Boolean)),
  ];
  const finalRoundsByProcess = new Map(),
    roundsById = new Map();
  if (processIds.length) {
    for (let from = 0; ; from += 1000) {
      const { data: rounds, error } = await supabase
        .from("recruitment_rounds")
        .select("id,process_id,round_order")
        .in("process_id", processIds)
        .range(from, from + 999);
      if (error)
        throw Object.assign(
          new Error(
            "Could not load recruitment rounds to determine drive status.",
          ),
          { status: 400, code: "DRIVE_STATUS_QUERY_FAILED" },
        );
      for (const round of rounds || []) {
        roundsById.set(round.id, round);
        const prior = finalRoundsByProcess.get(round.process_id);
        if (!prior || round.round_order > prior.round_order)
          finalRoundsByProcess.set(round.process_id, round);
      }
      if (!rounds || rounds.length < 1000) break;
    }
  }
  const allRoundIds = [...roundsById.keys()],
    finishedProcesses = new Set(),
    activeProcesses = new Set();
  if (allRoundIds.length) {
    const processByRound = new Map(
      [...roundsById.values()].map((round) => [round.id, round.process_id]),
    );
    const finalRoundIds = new Set(
      [...finalRoundsByProcess.values()].map((round) => round.id),
    );
    for (let from = 0; ; from += 1000) {
      const { data: progress, error } = await supabase
        .from("recruitment_progress")
        .select("round_id,result_status,attendance_status")
        .in("round_id", allRoundIds)
        .range(from, from + 999);
      if (error)
        throw Object.assign(
          new Error(
            "Could not load recruitment attendance and results to determine drive status.",
          ),
          { status: 400, code: "DRIVE_STATUS_QUERY_FAILED" },
        );
      for (const row of progress || []) {
        const processId = processByRound.get(row.round_id);
        if (!processId) continue;
        if (row.attendance_status === "present") activeProcesses.add(processId);
        if (row.result_status === "passed" && finalRoundIds.has(row.round_id))
          finishedProcesses.add(processId);
      }
      if (!progress || progress.length < 1000) break;
    }
  }
  return drives.map((drive) => {
    const passedFinalRound = Boolean(
      drive.process_id && finishedProcesses.has(drive.process_id),
    );
    const hasAttendance =
      (drive.drive_registrations || []).some(
        (registration) => registration.attendance_status === "present",
      ) || Boolean(drive.process_id && activeProcesses.has(drive.process_id));
    const status = passedFinalRound
      ? "completed"
      : hasAttendance
        ? "active"
        : "upcoming";
    return {
      ...drive,
      status,
      derived_status: status,
      has_attendance: hasAttendance,
      passed_final_round: passedFinalRound,
    };
  });
}
