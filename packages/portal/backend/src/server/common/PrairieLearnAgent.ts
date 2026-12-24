import { ICourseController, SubmissionInterpretation } from "@backend/controllers/CourseController";
import { DatabaseController } from "@backend/controllers/DatabaseController";
import { DeliverablesController } from "@backend/controllers/DeliverablesController";
import { GradesController } from "@backend/controllers/GradesController";
import { JobContext } from "@backend/controllers/JobController";
import { Factory } from "@backend/Factory";
import { AuditLabel, Deliverable, Grade, JobWatermark, Person, Result } from "@backend/Types";
import Config, { ConfigKey } from "@common/Config";
import Log from "@common/Log";
import Util from "@common/Util";
import fetch, { RequestInit } from "node-fetch";

/**
 * Just the parts of the PrairieLearn payloads this connector reads. These are not exhaustive; the
 * responses carry far more (see docs/developer/prairielearn-connector-plan.md).
 */
export interface PLAssessment {
	assessment_id: string;
	assessment_label: string; // e.g. "LA1"; this is the Classy delivId
	assessment_name: string; // the tid, e.g. "lecture/lec01"
	title: string;
}

export interface PLAssessmentInstance {
	assessment_instance_id: string;
	assessment_label: string;
	user_uid: string; // "<cwl>@ubc.ca"
	user_role: string; // "Student" | "Staff"
	modified_at: string; // the incremental key
}

export interface PLSubmission {
	submission_id: string;
	assessment_instance_id: string;
	date: string;
	feedback: any; // { succeeded, job_id, results: { report: { overall: { bucket } } } }
}

/**
 * The PrairieLearn sync's watermark row.
 *
 * `key` is the assessment_instance_id. The two extra fields are the change-detection axes; both must
 * match for an instance to be considered unchanged:
 *   modifiedAt      what PrairieLearn last reported for the instance
 *   closeTimestamp  the Deliverable.closeTimestamp it was evaluated against
 *
 * NOTE: closeTimestamp is part of change detection, not just a record. Extending or tightening a
 * deliverable's close date changes which submissions count but does NOT change PrairieLearn's
 * modified_at, so without it a deadline change would never be picked up and the affected grades
 * would silently never appear.
 */
export interface PrairieLearnWatermark extends JobWatermark {
	delivId: string;
	modifiedAt: string;
	closeTimestamp: number;
	submissionCount: number;
	/**
	 * Whether this sync wrote a grade for the instance. Absent on rows written before 2026-09-15.
	 *
	 * This is what makes a stuck instance visible. An instance first synced before PrairieLearn's
	 * external grader finished has no gradeable submission, so no grade is written -- and if the
	 * grader finishing does not change the instance's modified_at, change detection then skips it
	 * on every later run, forever, with nothing but instancesSkipped++ to show for it. With this
	 * flag the skip can say "skipped, and it never had a grade", which is a fault to chase.
	 */
	gradeWritten?: boolean;
	/** the PrairieLearn uid the instance belongs to, so a student's watermarks can be found without going via grades. Absent before 2026-09-15. */
	userUid?: string;
}

/**
 * What a sync run did; stored as Job.summary and rendered in the admin UI.
 */
/**
 * What a reinterpret run did. See PrairieLearnAgent::reinterpret.
 */
export interface PLReinterpretSummary {
	resultsSeen: number;
	resultsRewritten: number;
	/** archived payload present but the course could not read it; these keep their old report */
	resultsFailed: string[];
	/**
	 * Results with no archived payload, which cannot be re-derived at all.
	 *
	 * These predate the archive (or predate it covering the whole feedback). A forced sync is the
	 * only way to refresh them, because the input no longer exists locally.
	 */
	resultsWithoutArchive: number;
	cancelled: boolean;
}

export interface PLSyncSummary {
	instancesSeen: number;
	instancesSynced: number;
	instancesSkipped: number; // unchanged since the last sync
	gradesWritten: number;
	resultsWritten: number;
	deliverablesCreated: string[];
	submissionsAfterClose: number; // attempts made after the deliverable closed; see syncInstance()
	/**
	 * Student attempts whose uid did not join to a Classy person.
	 *
	 * This is the signal that something is systematically wrong -- the wrong join field, the wrong
	 * uid domain -- which otherwise looks exactly like "no students have submitted yet". It is kept
	 * to students so that it stays a short list worth reading.
	 */
	unmatchedUids: string[];

	/**
	 * The same thing for non-student roles, kept apart so it cannot drown the list above.
	 *
	 * Syncing every role means PrairieLearn accounts that were never in the classlist -- an
	 * instructor, a PL admin, a test account -- now reach the join and fail it on every run. That is
	 * expected and permanent, not a fault to chase, so it is reported separately.
	 */
	unmatchedNonStudentUids: string[];

	/**
	 * Why an examined instance produced no grade, by student uid. These are the exits from
	 * syncInstance() that used to be silent; each list is deduplicated and student-only, like
	 * unmatchedUids, so it stays a short list worth reading. An instance appears in at most one.
	 */
	/** joined, submissions fetched, but every one was un-gradeable (grader pending/failed, or no usable score) */
	noGradeableSubmission: string[];
	/** joined, gradeable submissions exist, but every one was attempted after the deliverable closed */
	allAfterClose: string[];
	/** joined, but PrairieLearn returned no submissions at all (opened, never submitted) -- a count; not a fault */
	noSubmissions: number;
	/**
	 * Skipped as unchanged by a watermark that records NO grade was written last time. If a student
	 * has feedback on PrairieLearn but is blank in Classy and appears here, the grader finished after
	 * the last sync without moving modified_at: run a forced sync.
	 */
	skippedWithoutGrade: string[];
	/** skipped as unchanged by a watermark that predates gradeWritten (unknown either way); a forced sync refreshes them */
	skippedUnknownGrade: number;
	/** why individual submissions were not gradeable, across all examined instances */
	submissionsNotGradeable: { noFeedback: number; graderFailed: number; noUsableScore: number };

	/**
	 * Assessment instances whose grading payload the course could not interpret.
	 *
	 * interpretSubmission throws when a payload is recognisably wrong, which is deliberate: it must
	 * not be confused with "not graded yet". One such instance fails on its own and is listed here;
	 * the run continues, because a single malformed submission must not cost a whole class its sync.
	 *
	 * NOTE: a failed instance is NOT watermarked, so the next run retries it. That is the point --
	 * fix the grader (or the interpretation) and re-sync, rather than having to force a re-fetch
	 * past a watermark that recorded a failure as if it were success.
	 */
	instancesFailed: string[];

	cancelled: boolean;
}

/**
 * A minimal fetch, so specs can drive the whole agent without a network or a mocking library.
 *
 * NOTE: the repo declares neither nock nor sinon, and ClasslistAgentSpec sidesteps the problem by
 * never exercising fetchClasslist at all. Injecting the fetcher lets the sync logic be tested end to
 * end against captured fixtures instead.
 */
export type PLFetcher = (path: string) => Promise<any>;

/** A submission and what the course made of it; they are always handled as a pair. */
interface InterpretedSubmission {
	submission: PLSubmission;
	interpretation: SubmissionInterpretation;
}

export class PrairieLearnAgent {
	/**
	 * Whether to persist the student's submitted source alongside the grading report.
	 *
	 * Set to false to stop persisting student code. Reports are unaffected; only
	 * output.custom.submittedFiles is dropped. NOTE: this stops *new* writes only -- documents that
	 * already carry files keep them until a cleanup script removes them.
	 */
	private static readonly PERSIST_SUBMITTED_FILES = true;

	/**
	 * How many instances to fetch at once. PrairieLearn publishes no rate limits and none appear in
	 * its source, so this is deliberately modest.
	 */
	private static readonly CONCURRENCY = 8;

	/**
	 * Result.input.target.ref is part of the key writeResult upserts on
	 * (delivId, repoId, commitSHA, ref). It MUST be stable across runs: if it varies, re-running
	 * creates duplicates instead of updating.
	 */
	private static readonly RESULT_REF = "prairielearn";

	/**
	 * Dates given to a deliverable this agent creates, in the course timezone (Canada/Pacific).
	 *
	 * These are only ever defaults for a deliverable that did not exist: the agent never rewrites an
	 * existing one, so editing a date in Classy sticks. PrairieLearn owns the real availability
	 * windows; these exist so the Classy record is sensible rather than showing 1969.
	 */
	private static readonly DEFAULT_OPEN = Date.parse("2026-09-01T00:00:00-07:00"); // PDT
	private static readonly DEFAULT_CLOSE = Date.parse("2035-12-31T18:00:00-08:00"); // PST

	/**
	 * The `kind` this agent's watermark rows are stored under, in the shared jobWatermarks
	 * collection. Matches the job kind registered in BackendServer.
	 */
	private static readonly WATERMARK_KIND = "prairielearn-sync";

	private readonly fetcher: PLFetcher;

	/**
	 * The course controller that interprets grading payloads.
	 *
	 * Injected, and resolved lazily when it is not: the agent must not build a live GitHub client
	 * just to obtain a controller it never uses for GitHub (which is what GradesController does).
	 * Injection is also what lets a spec supply its own interpretation.
	 */
	private readonly controller: ICourseController | null;

	private db: DatabaseController = DatabaseController.getInstance();

	public constructor(fetcher?: PLFetcher, controller?: ICourseController) {
		this.fetcher = typeof fetcher === "undefined" ? this.defaultFetcher.bind(this) : fetcher;
		this.controller = typeof controller === "undefined" ? null : controller;
	}

	/**
	 * The course controller, resolved once per sync run rather than per submission.
	 */
	private async getController(): Promise<ICourseController> {
		if (this.controller !== null) {
			return this.controller;
		}
		return await Factory.getCourseController();
	}

	/**
	 * Whether PrairieLearn is configured for this deployment.
	 *
	 * NOTE: uses hasProp, not getProp: getProp logs two ERROR lines for a missing key, so probing an
	 * optional feature with it would fill the log with false alarms. hasProp only tests for
	 * undefined, so a blank value in .env would pass it -- hence the emptiness check too.
	 *
	 * @returns {boolean}
	 */
	public static isConfigured(): boolean {
		const c = Config.getInstance();
		const required = [ConfigKey.prairieLearnUrl, ConfigKey.prairieLearnToken, ConfigKey.prairieLearnCourseInstanceId];
		for (const key of required) {
			if (c.hasProp(key) === false) {
				return false;
			}
			const val = c.getProp(key);
			if (val === null || String(val).trim() === "") {
				return false;
			}
		}
		return true;
	}

	public async fetchAssessments(): Promise<PLAssessment[]> {
		return (await this.fetcher("/assessments")) as PLAssessment[];
	}

	public async fetchInstances(assessmentId: string): Promise<PLAssessmentInstance[]> {
		return (await this.fetcher("/assessments/" + assessmentId + "/assessment_instances")) as PLAssessmentInstance[];
	}

	public async fetchSubmissions(assessmentInstanceId: string): Promise<PLSubmission[]> {
		return (await this.fetcher("/assessment_instances/" + assessmentInstanceId + "/submissions")) as PLSubmission[];
	}

	/**
	 * Pulls grades for every mapped assessment.
	 *
	 * @param requesterId Person.id, for the audit record
	 * @param ctx job context; progress and cancellation
	 * @returns {Promise<PLSyncSummary>}
	 */
	/**
	 * @param force re-sync every instance, ignoring the watermark.
	 *
	 * The watermark exists so a routine sync does not refetch work that has not changed. But a
	 * Result's report is *derived at sync time* by the course's interpretSubmission and then stored:
	 * changing that interpretation does not rewrite what is already in the database, and an
	 * unchanged instance will be skipped forever. This is the escape hatch for that -- run it once
	 * after changing how a payload is read.
	 */
	/**
	 * @param traceUids uids (or bare CWLs) to log every decision for, at INFO. For "this student has
	 * feedback on PrairieLearn but is blank in Classy": pass their uid, run a sync, read the log. Also
	 * honours PRAIRIELEARN_TRACE_UIDS from .env (comma-separated). See traceUidsFrom().
	 */

	// biome-ignore lint/complexity/noExcessiveLinesPerFunction: let sync be itself... for now
	public async sync(requesterId: string, ctx?: JobContext, force: boolean = false, traceUids: string[] = []): Promise<PLSyncSummary> {
		const trace = this.traceSet(traceUids);
		if (trace.size > 0) {
			Log.info("PrairieLearnAgent::sync(..) - TRACE enabled for: " + Array.from(trace).join(", "));
		}
		const start = Date.now();
		Log.info("PrairieLearnAgent::sync( " + requesterId + " ) - start");

		if (PrairieLearnAgent.isConfigured() === false) {
			throw new Error("PrairieLearn is not configured; set PRAIRIELEARN_* in .env");
		}

		const summary: PLSyncSummary = {
			instancesSeen: 0,
			instancesSynced: 0,
			instancesSkipped: 0,
			gradesWritten: 0,
			resultsWritten: 0,
			deliverablesCreated: [],
			submissionsAfterClose: 0,
			unmatchedUids: [],
			unmatchedNonStudentUids: [],
			noGradeableSubmission: [],
			allAfterClose: [],
			noSubmissions: 0,
			skippedWithoutGrade: [],
			skippedUnknownGrade: 0,
			submissionsNotGradeable: { noFeedback: 0, graderFailed: 0, noUsableScore: 0 },
			instancesFailed: [],
			cancelled: false,
		};

		const assessments = await this.fetchAssessments();
		Log.info("PrairieLearnAgent::sync(..) - assessments: " + assessments.length);

		await this.ensureDeliverables(assessments, summary);

		// deliverables are needed during enumeration too: a changed close date makes an otherwise
		// unchanged instance eligible for resync
		const deliverables = await this.resolveDeliverables();

		// read once, not per instance: there is one for every instance the term has produced
		const watermarks = await this.readWatermarks();

		// enumerate; this is the only place modified_at is exposed
		const pending: PLAssessmentInstance[] = [];
		for (const assessment of assessments) {
			const instances = await this.fetchInstances(assessment.assessment_id);
			for (const instance of instances) {
				summary.instancesSeen++;
				// NOTE: user_role is deliberately NOT filtered. This used to skip anything that was
				// not "Student", on the grounds that staff attempts are not grades -- but staff do
				// real PrairieLearn activities, and their grades are exactly what you want when
				// checking a grade sheet (the same reason staff repos are provisioned and collect
				// real AutoTest results). The join to a Classy person is the filter that matters:
				// an attempt by someone with no Person record cannot be written anywhere and is
				// reported in summary.unmatchedUids instead.
				const close = deliverables.get(instance.assessment_label)?.closeTimestamp ?? Number.MAX_SAFE_INTEGER;
				const traced = this.isTraced(trace, instance.user_uid);
				const existing = watermarks.get(instance.assessment_instance_id) ?? null;
				if (traced === true) {
					Log.info(
						"PrairieLearnAgent::TRACE( " +
							instance.user_uid +
							" ) - enumerated; deliv: " +
							instance.assessment_label +
							"; instance: " +
							instance.assessment_instance_id +
							"; role: " +
							instance.user_role +
							"; PL modified_at: " +
							instance.modified_at +
							"; close: " +
							new Date(close).toISOString() +
							"; watermark: " +
							(existing === null
								? "none"
								: JSON.stringify({
										modifiedAt: existing.modifiedAt,
										closeTimestamp: existing.closeTimestamp,
										gradeWritten: existing.gradeWritten,
										syncedAt: existing.syncedAt,
									})) +
							"; force: " +
							force
					);
				}
				if (force === false && existing !== null && this.isUnchanged(existing, instance, close) === true) {
					summary.instancesSkipped++;
					// the skip that used to be invisible: say whether the skipped instance ever produced a grade
					if (existing.gradeWritten === false && instance.user_role === "Student") {
						if (summary.skippedWithoutGrade.indexOf(instance.user_uid) === -1) {
							summary.skippedWithoutGrade.push(instance.user_uid);
						}
					} else if (typeof existing.gradeWritten === "undefined") {
						summary.skippedUnknownGrade++;
					}
					if (traced === true) {
						Log.info(
							"PrairieLearnAgent::TRACE( " +
								instance.user_uid +
								" ) - SKIPPED as unchanged; gradeWritten last time: " +
								existing.gradeWritten +
								" (force=true to re-examine)"
						);
					}
					continue;
				}
				pending.push(instance);
			}
		}
		Log.info("PrairieLearnAgent::sync(..) - instances to sync: " + pending.length + " of " + summary.instancesSeen);

		const people = await this.resolvePeople();

		let done = 0;
		await Util.processConcurrently(pending, PrairieLearnAgent.CONCURRENCY, async (instance: PLAssessmentInstance) => {
			// NOTE: checked BEFORE the unit of work starts, never part-way through it. Everything
			// already in flight completes; only the next instance is skipped.
			if (typeof ctx !== "undefined" && ctx.isCancelled() === true) {
				summary.cancelled = true;
				return false;
			}

			try {
				await this.syncInstance(instance, people, deliverables, summary, ctx, this.isTraced(trace, instance.user_uid));
			} catch (err) {
				// One instance's payload could not be interpreted. Record it and keep going: the
				// alternative is that a single bad submission stops every remaining student from
				// being graded. Deliberately not watermarked, so the next run retries it.
				Log.error("PrairieLearnAgent::sync(..) - instance failed; id: " + instance.assessment_instance_id + "; ERROR: " + err.message);
				if (summary.instancesFailed.indexOf(instance.assessment_instance_id) === -1) {
					summary.instancesFailed.push(instance.assessment_instance_id);
				}
			}

			done++;
			if (typeof ctx !== "undefined" && done % 25 === 0) {
				await ctx.progress(done, pending.length, "syncing PrairieLearn submissions");
			}
			return true;
		});

		await this.db.writeAudit(
			AuditLabel.GRADE_ADMIN,
			requesterId,
			{},
			{},
			{
				source: "prairielearn",
				grades: summary.gradesWritten,
			}
		);

		// The counts alone cannot be acted on: "26 unmatched students" reads exactly the same
		// whether the join field is wrong for the whole class or 26 people are simply absent from
		// the classlist. The uids and the domain being stripped are what separate those two, and
		// until now nothing printed them -- the summary carried the list, the admin UI rendered
		// only its length, and this log line did not mention it at all.
		if (summary.unmatchedUids.length > 0) {
			Log.warn(
				"PrairieLearnAgent::sync(..) - " +
					summary.unmatchedUids.length +
					" student uid(s) did not join to a Classy person; joined on Person.githubId (CWL); uid domain: " +
					this.uidDomain() +
					"; uids: " +
					summary.unmatchedUids.join(", ")
			);
		}
		if (summary.unmatchedNonStudentUids.length > 0) {
			// Expected and permanent: staff and PL admins need not be on the classlist. Logged at
			// info so it never reads as a fault to chase, but still logged -- an account that
			// SHOULD have matched is easier to spot here than in a bare count.
			Log.info(
				"PrairieLearnAgent::sync(..) - " +
					summary.unmatchedNonStudentUids.length +
					" non-student uid(s) did not join (expected); uids: " +
					summary.unmatchedNonStudentUids.join(", ")
			);
		}

		// The exits that used to be silent. Each is a student who has an attempt on PrairieLearn and
		// no grade in Classy, with the reason. The first list is informational: after a forced sync
		// it is exactly the students from the other three, and it only matters for a student who
		// now has feedback on PrairieLearn (a forced sync picks that up).
		if (summary.skippedWithoutGrade.length > 0) {
			Log.info(
				"PrairieLearnAgent::sync(..) - " +
					summary.skippedWithoutGrade.length +
					" student(s) unchanged since the last sync and still without a grade (never submitted, nothing gradeable, or only after close). Normal; a forced sync re-examines them if any now have feedback on PrairieLearn. uids: " +
					summary.skippedWithoutGrade.join(", ")
			);
		}
		if (summary.noGradeableSubmission.length > 0) {
			Log.warn(
				"PrairieLearnAgent::sync(..) - " +
					summary.noGradeableSubmission.length +
					" student instance(s) examined but NO submission was gradeable (grader pending/failed, or no usable score); uids: " +
					summary.noGradeableSubmission.join(", ")
			);
		}
		if (summary.allAfterClose.length > 0) {
			Log.warn(
				"PrairieLearnAgent::sync(..) - " +
					summary.allAfterClose.length +
					" student instance(s) had gradeable work only AFTER the deliverable closed (check Deliverable.closeTimestamp); uids: " +
					summary.allAfterClose.join(", ")
			);
		}

		Log.info(
			"PrairieLearnAgent::sync(..) - done; synced: " +
				summary.instancesSynced +
				"; grades: " +
				summary.gradesWritten +
				"; skipped unchanged: " +
				summary.instancesSkipped +
				" (" +
				summary.skippedWithoutGrade.length +
				" without a grade, " +
				summary.skippedUnknownGrade +
				" unknown)" +
				"; no submissions: " +
				summary.noSubmissions +
				"; un-gradeable submissions: " +
				JSON.stringify(summary.submissionsNotGradeable) +
				"; took: " +
				Util.took(start)
		);
		return summary;
	}

	/**
	 * Fetches and stores one assessment instance.
	 */
	private async syncInstance(
		instance: PLAssessmentInstance,
		people: Map<string, Person>,
		deliverables: Map<string, Deliverable>,
		summary: PLSyncSummary,
		ctx?: JobContext,
		traced: boolean = false
	): Promise<void> {
		const cwl = this.uidToCwl(instance.user_uid);
		const person = people.get(cwl);
		if (traced === true) {
			Log.info(
				"PrairieLearnAgent::TRACE( " +
					instance.user_uid +
					" ) - join: uid -> cwl '" +
					cwl +
					"' -> person " +
					(typeof person === "undefined" ? "NOT FOUND (no Person.githubId === cwl)" : person.id + " (kind: " + person.kind + ")")
			);
		}
		if (typeof person === "undefined") {
			// NOTE: reported, never silently dropped. A systematic mismatch (wrong join field, wrong
			// uid domain) otherwise looks exactly like "no students have submitted yet". Non-student
			// roles go in their own list: those misses are expected (staff need not be in the
			// classlist) and would otherwise bury the ones that matter.
			const bucket = instance.user_role === "Student" ? summary.unmatchedUids : summary.unmatchedNonStudentUids;
			if (bucket.indexOf(instance.user_uid) === -1) {
				bucket.push(instance.user_uid);
			}
			return;
		}

		const deliv = deliverables.get(instance.assessment_label);
		const closeTimestamp = deliv?.closeTimestamp ?? Number.MAX_SAFE_INTEGER;

		const submissions = await this.fetchSubmissions(instance.assessment_instance_id);
		if (traced === true) {
			Log.info(
				"PrairieLearnAgent::TRACE( " +
					instance.user_uid +
					" ) - deliverable: " +
					(deliv
						? deliv.id + " (close " + new Date(closeTimestamp).toISOString() + ")"
						: "NONE for label '" + instance.assessment_label + "'") +
					"; submissions fetched: " +
					submissions.length
			);
		}

		// The course reads the grading payload; Classy does not. See ICourseController.
		const cc = await this.getController();
		const graded = await this.interpretAll(submissions, deliv, cc, summary, traced ? instance.user_uid : null, ctx);

		// NOTE: every graded submission is stored as a Result, including late ones. The Results are
		// the analysis archive and should record what actually happened; only the *grade* is gated.
		for (const candidate of graded) {
			await this.writeResultFor(instance, candidate.submission, candidate.interpretation, person);
			summary.resultsWritten++;
		}

		// NOTE: gated on when the attempt was made, NOT on when the sync ran. Syncing late must not
		// change anyone's grade, and re-syncing must be idempotent -- both of which would break if
		// this compared against Date.now().
		//
		// The gate is applied HERE, after interpretation: the course says what an attempt is worth,
		// Classy says whether it counts. A course cannot grade late work by answering differently.
		const onTime = graded.filter((c) => this.attemptedAt(c.submission) <= closeTimestamp);
		summary.submissionsAfterClose += graded.length - onTime.length;

		if (traced === true) {
			Log.info(
				"PrairieLearnAgent::TRACE( " +
					instance.user_uid +
					" ) - gradeable: " +
					graded.length +
					" of " +
					submissions.length +
					"; on time (attempted <= close): " +
					onTime.length
			);
		}

		if (onTime.length === 0) {
			// say WHY, per student, instead of only bumping a counter
			if (instance.user_role === "Student") {
				if (submissions.length === 0) {
					summary.noSubmissions++;
				} else if (graded.length === 0) {
					if (summary.noGradeableSubmission.indexOf(instance.user_uid) === -1) {
						summary.noGradeableSubmission.push(instance.user_uid);
					}
				} else if (summary.allAfterClose.indexOf(instance.user_uid) === -1) {
					summary.allAfterClose.push(instance.user_uid);
				}
			}
			if (traced === true) {
				Log.info(
					"PrairieLearnAgent::TRACE( " +
						instance.user_uid +
						" ) - NO GRADE WRITTEN; reason: " +
						(submissions.length === 0 ? "no submissions" : graded.length === 0 ? "no gradeable submission" : "all attempts after close") +
						"; watermark recorded with gradeWritten=false"
				);
			}
			// nothing gradeable: either no usable submission at all, or everything arrived after the
			// deliverable closed. Record the watermark so we do not refetch, but write NO grade --
			// a missing grade is not a zero, and late work is not a zero either.
			//
			// NOTE: this does not *remove* a grade written by an earlier sync. If a close date is
			// tightened after grades exist, previously-synced grades stay; deleting them
			// automatically would be a destructive side effect of a routine sync.
			await this.markSynced(instance, closeTimestamp, graded.length, false);
			summary.instancesSynced++;
			return;
		}

		const best = this.bestSubmission(onTime);
		await this.writeGradeFor(instance, best.submission, best.interpretation, person);
		summary.gradesWritten++;
		if (traced === true) {
			Log.info(
				"PrairieLearnAgent::TRACE( " +
					instance.user_uid +
					" ) - GRADE WRITTEN for person " +
					person.id +
					" / " +
					instance.assessment_label +
					"; score: " +
					best.interpretation.score +
					"; displayScore: " +
					best.interpretation.displayScore +
					"; from submission " +
					best.submission.submission_id +
					" at " +
					best.submission.date
			);
		}

		await this.markSynced(instance, closeTimestamp, graded.length, true);
		summary.instancesSynced++;
	}

	/**
	 * When the attempt was made, from the submission itself.
	 *
	 * @param submission
	 * @returns {number} epoch ms; 0 if the date is unparseable, so a bad date is treated as very
	 * early rather than accidentally counting as on time
	 */
	private attemptedAt(submission: PLSubmission): number {
		const t = Date.parse(submission?.date);
		return Number.isNaN(t) ? 0 : t;
	}

	/**
	 * Submissions that actually carry a grading result, paired with what the course made of them.
	 *
	 * A null interpretation means the grading job did not succeed or carries no report: pending or
	 * broken runs, NOT a score of "beginning". A THROW means the payload was recognisably wrong, and
	 * is deliberately not caught here -- syncInstance fails that instance and records it, rather
	 * than grading a class from a payload nobody understood.
	 */
	private async interpretAll(
		submissions: PLSubmission[],
		deliv: Deliverable,
		cc: ICourseController,
		summary: PLSyncSummary,
		traceUid: string | null = null,
		ctx?: JobContext
	): Promise<InterpretedSubmission[]> {
		const out: InterpretedSubmission[] = [];
		for (const s of submissions) {
			const interpretation = await cc.interpretSubmission(s, deliv);
			if (interpretation === null || typeof interpretation === "undefined") {
				// The course's answer is a black box, but the two states PrairieLearn itself exposes are
				// not: the grader never finished, or it finished and the course found nothing usable.
				// Those need different fixes (wait / look at the grader), so they are counted apart.
				const reason = this.notGradeableReason(s);
				summary.submissionsNotGradeable[reason]++;
				if (traceUid !== null) {
					Log.info(
						"PrairieLearnAgent::TRACE( " +
							traceUid +
							" ) - submission " +
							s.submission_id +
							" at " +
							s.date +
							": NOT gradeable (" +
							reason +
							"); feedback.succeeded=" +
							s?.feedback?.succeeded +
							"; overall=" +
							JSON.stringify(s?.feedback?.results?.report?.overall ?? null)
					);
				}
				continue;
			}
			if (traceUid !== null) {
				Log.info(
					"PrairieLearnAgent::TRACE( " +
						traceUid +
						" ) - submission " +
						s.submission_id +
						" at " +
						s.date +
						": gradeable; score " +
						interpretation.score +
						"; rank " +
						interpretation.rank +
						"; displayScore " +
						interpretation.displayScore
				);
			}
			out.push({ submission: s, interpretation: interpretation });
			void ctx; // reserved: per-submission reporting if this ever needs it
		}
		return out;
	}

	/** Which of the two PrairieLearn-visible states explains an un-gradeable submission; see interpretAll(). */
	private notGradeableReason(s: PLSubmission): "noFeedback" | "graderFailed" | "noUsableScore" {
		if (typeof s?.feedback === "undefined" || s.feedback === null) {
			return "noFeedback";
		}
		if (s.feedback.succeeded !== true) {
			return "graderFailed";
		}
		return "noUsableScore";
	}

	/**
	 * The set of uids to trace: the caller's list plus PRAIRIELEARN_TRACE_UIDS from .env, each accepted
	 * as a full uid ("tfu11@ubc.ca") or a bare CWL ("tfu11"); compared case-insensitively on the CWL.
	 */
	private traceSet(traceUids: string[]): Set<string> {
		const out = new Set<string>();
		const fromEnv = Config.getInstance().hasProp(ConfigKey.prairieLearnTraceUids)
			? String(Config.getInstance().getProp(ConfigKey.prairieLearnTraceUids) ?? "")
			: "";
		for (const raw of traceUids.concat(fromEnv.split(","))) {
			const t = String(raw ?? "").trim();
			if (t.length > 0) {
				out.add(this.uidToCwl(t).toLowerCase());
			}
		}
		return out;
	}

	private isTraced(trace: Set<string>, uid: string): boolean {
		return trace.size > 0 && trace.has(this.uidToCwl(uid).toLowerCase());
	}

	/** Job params -> trace list: accepts `traceUid: "x"` or `traceUids: "x,y"` / ["x","y"]. */
	public static traceUidsFrom(params: any): string[] {
		const out: string[] = [];
		const one = params?.traceUid;
		const many = params?.traceUids;
		if (typeof one === "string") {
			out.push(one);
		}
		if (typeof many === "string") {
			out.push(...many.split(","));
		} else if (Array.isArray(many)) {
			out.push(...many.map((m) => String(m)));
		}
		return out;
	}

	/**
	 * The best attempt: highest effective score, i.e. the explicit numeric score wherever the grader
	 * set one for this deliverable and student, and the bucket score otherwise.
	 *
	 * NOTE: when a numeric score is present it OUTRANKS the bucket ordering -- a "developing" worth
	 * 99 beats a "proficient" worth 80. That is deliberate: a grader that reports a number is
	 * making a finer-grained statement than the bucket, and the number is what the student is being
	 * graded on. With no numbers anywhere the ranking is exactly bucket order.
	 *
	 * NOTE: PrairieLearn's own best_submission_per_variant cannot be used for any of this. It ranks
	 * by `s.score DESC, s.date DESC`, and because every score is ~0 the tiebreak falls through to
	 * date -- so "best" always equals "latest", and a student who peaked then regressed would be
	 * graded on their regression.
	 *
	 * @param submissions
	 * @returns {{bucket: string, submission: PLSubmission}} null if none are gradeable
	 * @throws if a submission carries a bucket we do not know. Defaulting an unknown bucket to 0
	 * would silently zero the strongest students, and since PrairieLearn shows 0 to everyone anyway
	 * nothing would look wrong.
	 */
	public bestSubmission(candidates: InterpretedSubmission[]): InterpretedSubmission {
		let best: InterpretedSubmission = null;

		for (const candidate of candidates) {
			if (best === null) {
				best = candidate;
				continue;
			}

			const rank = candidate.interpretation.rank;
			const bestRank = best.interpretation.rank;

			// Highest rank wins; an exact tie goes to the most recent attempt.
			//
			// NOTE: this used to be a strict `>`, so the EARLIEST attempt won a tie. Latest is what
			// a student expects when they resubmit and score the same, and it is equally stable and
			// idempotent: the same submissions always pick the same winner, because attemptedAt is
			// read from the submission rather than from the clock.
			if (rank > bestRank) {
				best = candidate;
			} else if (rank === bestRank && this.attemptedAt(candidate.submission) >= this.attemptedAt(best.submission)) {
				best = candidate;
			}
		}
		return best;
	}

	/**
	 * Creates a Deliverable for any assessment that does not have one.
	 *
	 * NOTE: create only. A renamed or deleted PrairieLearn assessment leaves an orphan deliverable,
	 * which is a far better outcome than silently destroying the grades attached to it.
	 */
	private async ensureDeliverables(assessments: PLAssessment[], summary: PLSyncSummary): Promise<void> {
		const dc = new DeliverablesController();
		for (const assessment of assessments) {
			const delivId = assessment.assessment_label;
			const existing = await dc.getDeliverable(delivId);
			if (existing !== null) {
				continue; // never overwrite; the course may have customised it
			}

			const deliv: Deliverable = {
				id: delivId,
				URL: this.assessmentUrl(assessment.assessment_id),
				openTimestamp: PrairieLearnAgent.DEFAULT_OPEN,
				closeTimestamp: PrairieLearnAgent.DEFAULT_CLOSE,
				gradesReleased: false, // never expose on creation
				visibleToStudents: false, // flip deliberately, not as a side effect of a sync
				rubric: {},
				custom: { prairieLearn: { assessmentId: assessment.assessment_id, assessmentName: assessment.assessment_name } },
				lateAutoTest: false,
				shouldAutoTest: false,
				autotest: { dockerImage: "", studentDelay: 0, maxExecTime: 0, regressionDelivIds: [], custom: {} },
				shouldProvision: false, // no repos are involved
				repoPrefix: null,
				teamPrefix: null,
				importURL: null,
				teamMinSize: 1,
				teamMaxSize: 1,
				teamSameLab: false,
				teamStudentsForm: false,
			};
			await dc.saveDeliverable(deliv);
			summary.deliverablesCreated.push(delivId);
			Log.info("PrairieLearnAgent::ensureDeliverables(..) - created deliverable: " + delivId);
		}
	}

	/**
	 * All people, keyed by the field PrairieLearn uids join against.
	 *
	 * NOTE: loaded once rather than per instance. PersonController.getGitHubPerson must NOT be used
	 * here: on a miss it calls GitHub (isOnAdminTeam + isOnStaffTeam) and creates a Person if they
	 * are staff, so a 9,900-instance sweep would make thousands of GitHub calls and silently create
	 * records.
	 *
	 * NOTE: the join field is deployment-specific. ClasslistAgent sets githubId from CWL for
	 * github.students.cs and github.ubc, but from ACCT for github.ugrad.cs -- where that is true,
	 * matching PrairieLearn uids against githubId matches nothing at all.
	 */
	/**
	 * Deliverables by id, loaded once so the close-date check does not hit the database per instance.
	 *
	 * @returns {Promise<Map<string, Deliverable>>}
	 */
	private async resolveDeliverables(): Promise<Map<string, Deliverable>> {
		const all = await new DeliverablesController().getAllDeliverables();
		const map = new Map<string, Deliverable>();
		for (const deliv of all) {
			map.set(deliv.id, deliv);
		}
		return map;
	}

	private async resolvePeople(): Promise<Map<string, Person>> {
		const people = await this.db.getPeople();
		const map = new Map<string, Person>();
		for (const person of people) {
			if (typeof person.githubId === "string") {
				map.set(person.githubId.toLowerCase(), person);
			}
		}
		Log.info("PrairieLearnAgent::resolvePeople() - people: " + map.size);
		return map;
	}

	private uidToCwl(uid: string): string {
		if (typeof uid !== "string") {
			return "";
		}
		const domain = this.uidDomain();
		const idx = uid.indexOf(domain);
		return (idx > 0 ? uid.substring(0, idx) : uid).toLowerCase();
	}

	/**
	 * The uid suffix stripped to get a CWL.
	 *
	 * Its own method because the failure log names it: a uid carrying a different domain than this
	 * one is left whole by uidToCwl, and then joins to nothing -- which is indistinguishable from
	 * "not on the classlist" unless you can see both the uid and what was expected of it.
	 */
	private uidDomain(): string {
		return Config.getInstance().hasProp(ConfigKey.prairieLearnUidDomain)
			? Config.getInstance().getProp(ConfigKey.prairieLearnUidDomain)
			: "@ubc.ca";
	}

	private async writeGradeFor(
		instance: PLAssessmentInstance,
		submission: PLSubmission,
		interpretation: SubmissionInterpretation,
		person: Person
	): Promise<void> {
		const score = interpretation.score;

		const grade: Grade = {
			personId: person.id, // the stable csId, not the join field
			delivId: instance.assessment_label,
			score: score,
			comment: "",
			timestamp: Date.now(),
			urlName: instance.assessment_label,
			URL: this.instanceUrl(instance.assessment_instance_id),
			custom: {
				// whatever provenance the course attached (for 210: the grader's bucket)
				...(interpretation.custom ?? {}),
				// score stays numeric and displayScore carries the course's band (if it has one),
				// even when the grader reported an explicit number. displayScore is what the
				// *student* sees; score itself provides greater resolution for admins
				displayScore: interpretation.displayScore,
				source: "prairielearn",
				assessmentInstanceId: instance.assessment_instance_id,
				submissionId: submission.submission_id,
			},
		};
		await new GradesController().saveGrade(grade);
	}

	/**
	 * Re-derives every stored Result's report from its archived grader payload.
	 *
	 * The report on a Result is produced by the course's interpretSubmission when the result is
	 * synced, and then stored. Change how the payload is read -- a new category, a corrected
	 * mapping -- and rows already in the database keep the old reading; the watermark means a
	 * routine sync will not revisit them either.
	 *
	 * This is the cheap way to fix that: the whole grader payload is archived in
	 * output.custom.rawFeedback, so the new reading can be applied to what is already stored. No
	 * PrairieLearn traffic, no watermark to defeat, and it works when PrairieLearn is unreachable.
	 *
	 * NOTE: Results only. Grades are not touched: the grade comes from the score the grader
	 * reported, which a mapping change does not alter, and rewriting grades from an archive is a
	 * much bigger promise than fixing what the admin views render. Use a forced sync if grades
	 * themselves need to move.
	 */
	public async reinterpret(requesterId: string, ctx?: JobContext): Promise<PLReinterpretSummary> {
		Log.info("PrairieLearnAgent::reinterpret( " + requesterId + " ) - start");
		const start = Date.now();

		const summary: PLReinterpretSummary = {
			resultsSeen: 0,
			resultsRewritten: 0,
			resultsFailed: [],
			resultsWithoutArchive: 0,
			cancelled: false,
		};

		const cc = await this.getController();
		const deliverables = new Map<string, Deliverable>();
		for (const deliv of await new DeliverablesController().getAllDeliverables()) {
			deliverables.set(deliv.id, deliv);
		}

		// only this connector's results; an AutoTest result has no archived PrairieLearn payload
		const all = (await this.db.getAllResults()).filter((r) => r?.input?.target?.ref === PrairieLearnAgent.RESULT_REF);
		summary.resultsSeen = all.length;
		Log.info("PrairieLearnAgent::reinterpret(..) - PrairieLearn results: " + all.length);

		let done = 0;
		for (const result of all) {
			if (typeof ctx !== "undefined" && ctx.isCancelled() === true) {
				summary.cancelled = true;
				break;
			}

			const feedback = (result.output as any)?.custom?.rawFeedback;
			if (typeof feedback === "undefined" || feedback === null) {
				// predates the archive; the input is gone, so only a forced sync can refresh it
				summary.resultsWithoutArchive++;
				continue;
			}

			try {
				// rebuilt to the shape interpretSubmission expects; the fields it reads are the
				// feedback and, for logging, the ids -- all of which survived on the Result
				const submission = {
					submission_id: result.commitSHA,
					assessment_instance_id: result.repoId,
					date: new Date(result.output.timestamp).toISOString(),
					feedback: feedback,
				};

				const interpretation = await cc.interpretSubmission(submission, deliverables.get(result.delivId));
				if (interpretation === null || typeof interpretation === "undefined") {
					// the course now considers this ungradeable; leave the stored report alone rather
					// than replacing it with nothing
					summary.resultsFailed.push(result.commitSHA);
					continue;
				}

				result.output.report = interpretation.report;
				await this.db.writeResult(result);
				summary.resultsRewritten++;
			} catch (err) {
				Log.error("PrairieLearnAgent::reinterpret(..) - result failed; sha: " + result.commitSHA + "; ERROR: " + err.message);
				summary.resultsFailed.push(result.commitSHA);
			}

			done++;
			if (typeof ctx !== "undefined" && done % 100 === 0) {
				await ctx.progress(done, all.length, "re-deriving PrairieLearn reports");
			}
		}

		await this.db.writeAudit(AuditLabel.GRADE_ADMIN, requesterId, {}, {}, { kind: "prairielearn-reinterpret", summary: summary });

		Log.info("PrairieLearnAgent::reinterpret(..) - done; " + JSON.stringify(summary) + "; took: " + Util.took(start));
		return summary;
	}

	private async writeResultFor(
		instance: PLAssessmentInstance,
		submission: PLSubmission,
		interpretation: SubmissionInterpretation,
		person: Person
	): Promise<void> {
		const feedback = JSON.parse(JSON.stringify(submission.feedback));

		const custom: any = {};
		if (PrairieLearnAgent.PERSIST_SUBMITTED_FILES === true) {
			custom.submittedFiles = (submission as any)?.submitted_answer?._files ?? [];
		}

		// The grader's own report, kept beside the derived one.
		//
		// output.report is the DERIVED GradeReport -- the shape the admin views render. This is the
		// whole grader payload it came from, archived so a later change to the course's mapping can
		// be re-derived from storage (reinterpret()) instead of re-fetched from PrairieLearn, which
		// the watermark would skip anyway. It lives in output.custom because that is the archive:
		// never transported to the browser, unlike output.report.
		//
		// NOTE: the *whole* feedback, not just results.report. The report alone is not enough to
		// re-derive from: `results.custom.items` carries the per-test and per-mutant outcomes, and
		// it sits outside the report. Archiving only the report is what made the first version of
		// this un-re-derivable.
		custom.rawFeedback = feedback ?? null;

		// NOTE: the Result fields are deliberately repurposed; PrairieLearn has no repos or commits.
		// repoId is the assessment instance, commitSHA the submission id, and ref a fixed string --
		// together they are the key writeResult upserts on, so re-running is idempotent.
		const result: Result = {
			delivId: instance.assessment_label,
			repoId: instance.assessment_instance_id,
			commitURL: this.instanceUrl(instance.assessment_instance_id),
			commitSHA: submission.submission_id,
			people: [person.id],
			input: {
				target: {
					delivId: instance.assessment_label,
					repoId: instance.assessment_instance_id,
					botMentioned: false,
					adminRequest: false,
					shouldPromote: false,
					personId: person.id,
					kind: "prairielearn",
					cloneURL: null,
					commitSHA: submission.submission_id,
					commitURL: this.instanceUrl(instance.assessment_instance_id),
					postbackURL: null,
					timestamp: Date.parse(submission.date),
					ref: PrairieLearnAgent.RESULT_REF,
				},
				containerConfig: null,
			} as any,
			output: {
				timestamp: Date.parse(submission.date),
				// the course's translation, not the grader's shape; the raw one is in custom.rawFeedback
				report: interpretation.report,
				postbackOnComplete: false,
				state: "SUCCESS",
				custom: custom,
				graderTaskId: String(feedback?.job_id ?? ""),
			} as any,
		} as Result;

		await this.db.writeResult(result);
	}

	/**
	 * Whether this instance has already been synced at its current modified_at.
	 */
	/**
	 * @returns every watermark this agent has written, by assessment instance id
	 */
	private async readWatermarks(): Promise<Map<string, PrairieLearnWatermark>> {
		const marks = await this.db.getJobWatermarks<PrairieLearnWatermark>(PrairieLearnAgent.WATERMARK_KIND);
		return new Map(marks.map((mark) => [mark.key, mark]));
	}

	private isUnchanged(existing: PrairieLearnWatermark, instance: PLAssessmentInstance, closeTimestamp: number): boolean {
		// NOTE: both must match. A deadline change alters which submissions count while leaving
		// PrairieLearn's modified_at untouched, so comparing modified_at alone would skip the
		// instance forever and the corrected grade would never appear.
		return existing.modifiedAt === instance.modified_at && existing.closeTimestamp === closeTimestamp;
	}

	/**
	 * NOTE: records the modified_at observed during enumeration, NOT one re-read at fetch time. If a
	 * student submits between enumerate and fetch we will have stored the newer data against the
	 * older watermark, so the next run re-syncs the instance: wasteful, but it never misses a change.
	 * Recording a fetch-time value would open a window where a concurrent submission is skipped.
	 */
	private async markSynced(
		instance: PLAssessmentInstance,
		closeTimestamp: number,
		submissionCount: number,
		gradeWritten: boolean
	): Promise<void> {
		const mark: PrairieLearnWatermark = {
			gradeWritten: gradeWritten,
			userUid: instance.user_uid,
			kind: PrairieLearnAgent.WATERMARK_KIND,
			key: instance.assessment_instance_id,
			delivId: instance.assessment_label,
			modifiedAt: instance.modified_at,
			closeTimestamp: closeTimestamp,
			syncedAt: Date.now(),
			submissionCount: submissionCount,
		};
		await this.db.writeJobWatermark(mark);
	}

	private instanceUrl(assessmentInstanceId: string): string {
		const base = Config.getInstance().getProp(ConfigKey.prairieLearnUrl);
		const ci = Config.getInstance().getProp(ConfigKey.prairieLearnCourseInstanceId);
		return base + "/pl/course_instance/" + ci + "/assessment_instance/" + assessmentInstanceId;
	}

	private assessmentUrl(assessmentId: string): string {
		const base = Config.getInstance().getProp(ConfigKey.prairieLearnUrl);
		const ci = Config.getInstance().getProp(ConfigKey.prairieLearnCourseInstanceId);
		return base + "/pl/course_instance/" + ci + "/instructor/assessment/" + assessmentId;
	}

	/**
	 * The real network fetcher. Only its handling of a refusal is tested (against a local server);
	 * the rest contains no logic, and exercising it would need a live PrairieLearn.
	 */
	private async defaultFetcher(path: string): Promise<any> {
		const c = Config.getInstance();
		const url =
			c.getProp(ConfigKey.prairieLearnUrl) + "/pl/api/v1/course_instances/" + c.getProp(ConfigKey.prairieLearnCourseInstanceId) + path;

		const options: RequestInit = {
			method: "GET",
			headers: {
				// NOTE: a credential. Never log this header or the URL with it attached.
				"Private-Token": c.getProp(ConfigKey.prairieLearnToken),
			},
		};

		Log.trace("PrairieLearnAgent::defaultFetcher( " + path + " ) - requesting");
		const res = await fetch(url, options);
		if (res.status === 401) {
			throw new Error("PrairieLearn rejected the token (401); regenerate PRAIRIELEARN_TOKEN");
		}
		if (res.status === 403) {
			// also what a correct instance answers while the token's owner is locked into a PrairieTest session
			throw new Error(
				"PrairieLearn denied access (403); check PRAIRIELEARN_COURSE_INSTANCE_ID, and that the token's owner has no active PrairieTest session"
			);
		}
		if (res.ok === false) {
			throw new Error("PrairieLearn request failed; status: " + res.status + "; path: " + path);
		}
		return await res.json();
	}
}
