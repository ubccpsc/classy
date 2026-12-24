import Config, { ConfigCourses, ConfigKey } from "@common/Config";
import Log from "@common/Log";
import Util from "@common/Util";
import { Collection, Db, MongoClient } from "mongodb";

import {
	AuditEvent,
	AuditLabel,
	Auth,
	Course,
	Deliverable,
	FeedbackRecord,
	Grade,
	Handback,
	Job,
	JobWatermark,
	Person,
	Repository,
	Result,
	Team,
	TeamStatus,
} from "../Types";
import { TeamController } from "./TeamController";

export class DatabaseController {
	private static instance: DatabaseController = null;
	private db: Db = null;
	private writeDb: Db = null;
	private slowDb: Db = null;
	private readonly COURSECOLL = "course";
	private readonly PERSONCOLL = "people";
	private readonly GRADECOLL = "grades";
	private readonly RESULTCOLL = "results";

	/** Everything in a grade but its regrade history; see getGrades. */
	private static readonly WITHOUT_GRADE_HISTORY: ReadOptions["projection"] = { "custom.previousGrade": 0 };
	private readonly TEAMCOLL = "teams";
	private readonly DELIVCOLL = "deliverables";
	private readonly REPOCOLL = "repositories";
	private readonly AUTHCOLL = "auth";
	private readonly AUDITCOLL = "audit";
	private readonly FEEDBACKCOLL = "feedback";
	private readonly HANDBACKCOLL = "handbacks";
	private readonly JOBCOLL = "jobs";
	// NOTE: shared across job kinds; rows are scoped by their `kind` field. Generic from the
	// start because renaming a populated collection later needs a data migration.
	private readonly JOBWATERMARKCOLL = "jobWatermarks";

	/**
	 * use getInstance() instead.
	 */
	private constructor() {
		Log.info("DatabaseController::<init> - creating new controller");
	}

	/**
	 * Returns the current controller; shares Mongo connections.
	 *
	 * @returns {DatabaseController}
	 */
	public static getInstance() {
		if (DatabaseController.instance === null) {
			DatabaseController.instance = new DatabaseController();

			// verify that any mandatory objects that are in the db
			// not great to do this on
		}
		return DatabaseController.instance;
	}

	public async getPerson(recordId: string): Promise<Person | null> {
		const person = (await this.readSingleRecord(this.PERSONCOLL, { id: recordId })) as Person;
		Log.trace("DatabaseController::getPerson( " + recordId + " ) - found: " + (person !== null));
		return person;
	}

	public async getGitHubPerson(recordId: string): Promise<Person | null> {
		const person = (await this.readSingleRecord(this.PERSONCOLL, { githubId: recordId })) as Person;
		Log.trace("DatabaseController::getGitHubPerson( " + recordId + " ) - found: " + (person !== null));
		return person;
	}

	public async getRepository(recordId: string): Promise<Repository | null> {
		const repo = (await this.readSingleRecord(this.REPOCOLL, { id: recordId })) as Repository;
		Log.trace("DatabaseController::getRepository( " + recordId + " ) - found: " + (repo !== null));
		return repo;
	}

	public async getTeam(recordId: string): Promise<Team | null> {
		const team = (await this.readSingleRecord(this.TEAMCOLL, { id: recordId })) as Team;
		Log.trace("DatabaseController::getTeam( " + recordId + " ) - found: " + (team !== null));
		return team;
	}

	public async getAuth(personId: string): Promise<Auth | null> {
		const auth = (await this.readSingleRecord(this.AUTHCOLL, { personId: personId })) as Auth;
		Log.trace("DatabaseController::getAuthToken( " + personId + " ) - found: " + (auth !== null));
		return auth;
	}

	public async getRepositories(): Promise<Repository[]> {
		const repos = (await this.readRecords(this.REPOCOLL, QueryKind.FAST, false, {})) as Repository[];
		Log.trace("DatabaseController::getRepositories() - #: " + repos.length);
		return repos;
	}

	public async getCourseRecord(): Promise<Course | null> {
		const record = (await this.readSingleRecord(this.COURSECOLL, { id: Config.getInstance().getProp(ConfigKey.name) })) as Course;
		Log.trace("DatabaseController::getCourseRecord() - found: " + (record !== null));
		return record;
	}

	public async getTeams(): Promise<Team[]> {
		const teams = (await this.readRecords(this.TEAMCOLL, QueryKind.FAST, false, {})) as Team[];
		Log.trace("DatabaseController::getTeams() - #: " + teams.length);
		return teams;
	}

	/**
	 * Every result in the course, latest first.
	 *
	 * @param opts narrows the read (see ReadOptions); omitted, full documents with no limit
	 */
	public async getAllResults(opts: ReadOptions = {}): Promise<Result[]> {
		const query = {};
		const start = Date.now();
		Log.trace("DatabaseController::getAllResults() - start");
		// const latestFirst = {"input.pushInfo.timestamp": -1}; // most recent first
		const latestFirst = { "input.target.timestamp": -1 }; // most recent first
		const results = (await this.readRecords(this.RESULTCOLL, QueryKind.SLOW, false, query, latestFirst, opts)) as Result[];

		for (const result of results) {
			if (typeof (result.input as any).pushInfo !== "undefined" && typeof result.input.target === "undefined") {
				// this is a backwards compatibility step that can disappear in 2019
				// TODO: is this still needed?
				result.input.target = (result.input as any).pushInfo;
			}
		}
		Log.trace("DatabaseController::getAllResults() - done; #: " + results.length + "; took: " + Util.took(start));
		return results;
	}

	public async getGradedResults(deliv: string): Promise<Result[]> {
		const start = Date.now();
		Log.trace("DatabaseController::getGradedResults() - start");
		const pipeline = [
			{ $match: { delivId: deliv } },
			{ $group: { _id: "$URL" } },
			{
				$lookup: {
					from: this.RESULTCOLL,
					localField: "_id",
					foreignField: "commitURL",
					as: "results",
				},
			},
			{ $project: { result: { $arrayElemAt: ["$results", 0] } } },
		];
		const collection = await this.getCollection(this.GRADECOLL, QueryKind.SLOW);
		const results = (await collection.aggregate(pipeline).toArray()).map((r) => r.result);
		results.forEach((r) => delete r._id);
		Log.trace("DatabaseController::getGradedResults() - done; #: " + results.length + "; took: " + Util.took(start));
		return results;
	}

	public async getBestResults(deliv: string): Promise<Result[]> {
		const start = Date.now();
		Log.trace("DatabaseController::getBestResults() - start");
		const pipeline = [
			{ $match: { delivId: deliv } },
			{ $group: { _id: "$repoId", maxScore: { $max: "$output.report.scoreOverall" } } },
			{
				$lookup: {
					from: this.RESULTCOLL,
					let: { srcRepo: "$_id", score: "$maxScore" },
					pipeline: [
						{
							$match: {
								$expr: {
									$and: [{ $eq: ["$repoId", "$$srcRepo"] }, { $eq: ["$output.report.scoreOverall", "$$score"] }],
								},
							},
						},
					],
					as: "results",
				},
			},
			{ $project: { result: { $arrayElemAt: ["$results", 0] } } },
		];
		const collection = await this.getCollection(this.RESULTCOLL, QueryKind.SLOW);
		const results = (await collection.aggregate(pipeline).toArray()).map((r) => r.result);
		results.forEach((r) => delete r._id);
		Log.trace("DatabaseController::getBestResults() - done; #: " + results.length + "; took: " + Util.took(start));
		return results;
	}

	public async getTeamsForPerson(personId: string): Promise<Team[]> {
		Log.trace("DatabaseController::getTeamsForPerson( " + personId + " ) - start");
		const teams = await this.readRecords(this.TEAMCOLL, QueryKind.FAST, false, {});
		const myTeams = [];
		for (const t of teams as Team[]) {
			if (t.personIds.indexOf(personId) >= 0) {
				myTeams.push(t);
			}
		}
		return myTeams;
	}

	public async getRepositoriesForPerson(personId: string): Promise<Repository[]> {
		Log.trace("DatabaseController::getRepositoriesForPerson() - start");

		const query = [
			{
				$lookup: {
					from: "teams",
					localField: "teamIds",
					foreignField: "id",
					as: "teams",
				},
			},
			{
				$lookup: {
					from: "people",
					localField: "teams.personIds",
					foreignField: "id",
					as: "teammembers",
				},
			},
			{
				$match: { "teammembers.id": personId },
			},
		];

		const collection = await this.getCollection(this.REPOCOLL, QueryKind.FAST);
		return (await collection.aggregate(query).toArray()) as any[];
	}

	public async getPeople(): Promise<Person[]> {
		const people = (await this.readRecords(this.PERSONCOLL, QueryKind.FAST, false, {})) as Person[];
		Log.trace("DatabaseController::getPeople() - #: " + people.length);
		return people;
	}

	public async getDeliverables(): Promise<Deliverable[]> {
		const delivs = (await this.readRecords(this.DELIVCOLL, QueryKind.FAST, false, {})) as Deliverable[];
		Log.trace("DatabaseController::getDeliverables() - #: " + delivs.length);
		return delivs;
	}

	public async getDeliverable(id: string): Promise<Deliverable> {
		const deliv = (await this.readSingleRecord(this.DELIVCOLL, { id })) as Deliverable;
		Log.trace("DatabaseController::getDeliverable() - found: " + (deliv !== null));
		return deliv;
	}

	/**
	 * Returns all grades in the system. To increase performance, each grade record is pruned
	 * and its `custom` parameter has been removed.
	 *
	 * If you need the `custom` parameter, use `getGrade` instead.
	 *
	 * @returns {Promise<Grade[]>} all grades, less their custom field
	 */
	public async getGrades(): Promise<Grade[]> {
		const start = Date.now();
		Log.trace("DatabaseController::getGrades() - start");
		// custom.previousGrade is excluded in the query rather than deleted after it. No caller of a
		// bulk read ever saw it -- it used to be deleted here, once it had crossed the wire -- and it
		// nests a level with every save (see GradesController::saveGrade), so it is most of the bytes.
		const grades = (await this.readRecords(this.GRADECOLL, QueryKind.SLOW, false, {}, undefined, {
			projection: DatabaseController.WITHOUT_GRADE_HISTORY,
		})) as Grade[];

		// An aggregate that dropped all of custom (it went as far as {$project: {custom: 0}}) was tried
		// here and measured no faster, but it lost custom's other fields too; the projection above
		// removes only the history.
		// const col = await this.getCollection(this.GRADECOLL, QueryKind.FAST);
		// const grades = await col.aggregate([
		//     {$project: {_id: 0, custom: 0}}, // exclude _id and custom (custom.previousGrade is large)
		//     {
		//         $group: {
		//             _id: {delivId: "$delivId", personId: "$personId"},
		//             doc: {$first: "$$ROOT"}
		//         }
		//     },
		//     {$replaceRoot: {newRoot: "$doc"}}
		// ]).toArray() as Grade[];

		Log.trace("DatabaseController::getGrades() - done; #: " + grades.length + "; took: " + Util.took(start));
		return grades;
	}

	/**
	 * All grades for a single deliverable.
	 *
	 * getGrades() reads the whole collection; the grade export only ever wants one column, so this
	 * pushes the filter into mongo rather than pulling every grade in the course across the wire.
	 */
	public async getGradesForDeliverable(delivId: string): Promise<Grade[]> {
		const start = Date.now();
		Log.trace("DatabaseController::getGradesForDeliverable( " + delivId + " ) - start");
		const grades = (await this.readRecords(this.GRADECOLL, QueryKind.SLOW, false, { delivId: delivId }, undefined, {
			projection: DatabaseController.WITHOUT_GRADE_HISTORY,
		})) as Grade[]; // as getGrades() does

		Log.trace("DatabaseController::getGradesForDeliverable( " + delivId + " ) - done; #: " + grades.length + "; took: " + Util.took(start));
		return grades;
	}

	public async getGrade(personId: string, delivId: string): Promise<Grade | null> {
		const grade = (await this.readSingleRecord(this.GRADECOLL, { personId: personId, delivId: delivId })) as Grade;
		if (grade !== null) {
			Log.trace("DatabaseController::getGrade( " + personId + ", " + delivId + " ) - grade: " + grade.score);
		} else {
			Log.trace("DatabaseController::getGrade( " + personId + ", " + delivId + " ) - not found");
		}
		return grade;
	}

	/**
	 *
	 * @param delivId
	 * @param personId
	 * @param kind - "standard" or "check"
	 * @returns list of FeedbackRecords that have been shown to the personId
	 */
	public async getLatestFeedbackGiven(delivId: string, personId: string, kind: string): Promise<FeedbackRecord[] | null> {
		try {
			const latestFirst = { timestamp: -1 };
			const res = (await this.readRecords(
				this.FEEDBACKCOLL,
				QueryKind.FAST,
				true, // limit results to 400. We probably don't need that many, but there's no limit parameter for readRecords (yet)
				{ delivId, personId, kind },
				latestFirst
			)) as FeedbackRecord[];
			Log.trace("DatabaseController::getLatestFeedbackGiven() - #: " + res.length);
			return res;
		} catch (err) {
			Log.error("DatabaseController::getLatestFeedbackGiven(..) - ERROR: " + err);
		}
		return null;
	}

	public async writePerson(record: Person): Promise<boolean> {
		const existingPerson = await this.getPerson(record.id);
		if (existingPerson === null) {
			return await this.writeRecord(this.PERSONCOLL, record);
		} else {
			const query = { id: record.id };
			return await this.updateRecord(this.PERSONCOLL, query, record);
		}
	}

	public async writeTeam(record: Team): Promise<boolean> {
		const existingTeam = await this.getTeam(record.id);
		if (existingTeam === null) {
			return await this.writeRecord(this.TEAMCOLL, record);
		} else {
			const query = { id: record.id };
			return await this.updateRecord(this.TEAMCOLL, query, record);
		}
	}

	public async writeCourseRecord(record: Course): Promise<boolean> {
		const existingRecord = await this.getCourseRecord();
		if (existingRecord === null) {
			return await this.writeRecord(this.COURSECOLL, record);
		} else {
			const query = { id: record.id };
			return await this.updateRecord(this.COURSECOLL, query, record);
		}
	}

	/**
	 * Result records are associated with repos, SHAs, and delivIds. Really the repo could be removed
	 * as the SHA (or commitURL) would be enough to work with the delivId.
	 *
	 * @param {Result} record
	 * @returns {Promise<boolean>}
	 */
	public async writeResult(record: Result): Promise<boolean> {
		Log.trace("DatabaseController::writeResult(..) - start");

		const resultExists = await this.getResult(record.delivId, record.repoId, record.commitSHA, record.input.target.ref);
		if (resultExists === null) {
			Log.trace("DatabaseController::writeResult(..) - new");
			return await this.writeRecord(this.RESULTCOLL, record);
		} else {
			Log.trace("DatabaseController::writeResult(..) - update");
			const query = { commitSHA: record.commitSHA, repoId: record.repoId, delivId: record.delivId };
			return await this.updateRecord(this.RESULTCOLL, query, record);
		}
	}

	public async deleteAuth(record: Auth): Promise<boolean> {
		if (record !== null) {
			const success = await this.deleteRecord(this.AUTHCOLL, { personId: record.personId });
			Log.info("DatabaseController::deleteAuth( " + record.personId + " ) - success: " + success);
			return success;
		}
		return false;
	}

	public async deleteRepository(record: Repository): Promise<boolean> {
		if (record !== null) {
			Log.info("DatabaseController::deleteRepository( " + record.id + " ) - start");
			return await this.deleteRecord(this.REPOCOLL, { id: record.id });
		}
		return false;
	}

	public async deleteDeliverable(record: Deliverable): Promise<boolean> {
		if (record !== null) {
			Log.info("DatabaseController::deleteDeliverable( " + record.id + " ) - start");
			return await this.deleteRecord(this.DELIVCOLL, { id: record.id });
		}
		return false;
	}

	public async deletePerson(record: Person): Promise<boolean> {
		if (record !== null) {
			Log.info("DatabaseController::deletePerson( " + record.id + " ) - start");
			return await this.deleteRecord(this.PERSONCOLL, { id: record.id });
		}
		return false;
	}

	public async deleteTeam(record: Team): Promise<boolean> {
		if (record !== null) {
			Log.info("DatabaseController::deleteTeam( " + record.id + " ) - start");
			return await this.deleteRecord(this.TEAMCOLL, { id: record.id });
		}
		return false;
	}

	public async writeDeliverable(record: Deliverable): Promise<boolean> {
		const existingDeiverable = await this.getDeliverable(record.id);
		if (existingDeiverable === null) {
			return await this.writeRecord(this.DELIVCOLL, record);
		} else {
			const query = { id: record.id };
			return await this.updateRecord(this.DELIVCOLL, query, record);
		}
	}

	/**
	 * Writes a grade record. If a grade record (<delivId, personId> tuple) already exists, it is updated.
	 * This enforces that there will be at most one grade record per <delivId, personId> tuple.
	 *
	 * @param {Grade} record
	 * @returns {Promise<boolean>} whether the write was successful
	 */
	public async writeGrade(record: Grade): Promise<boolean> {
		const p = await this.getPerson(record.personId);
		if (p === null) {
			Log.warn("DatabaseController::writeGrade(..) - trying to write a grade for a personId that does not exist");
		}

		const gradeExists = await this.getGrade(record.personId, record.delivId);
		if (gradeExists === null) {
			return await this.writeRecord(this.GRADECOLL, record);
		} else {
			const query = { personId: record.personId, delivId: record.delivId };
			return await this.updateRecord(this.GRADECOLL, query, record);
		}
	}

	/**
	 * @param jobId
	 * @returns {Promise<Job | null>}
	 */
	public async getJob(jobId: string): Promise<Job | null> {
		return (await this.readSingleRecord(this.JOBCOLL, { id: jobId })) as Job;
	}

	/**
	 * Jobs matching a query, newest first.
	 *
	 * @param query e.g. {} for all, or { kind: "prairielearn-sync" }, or { state: JobState.RUNNING }
	 * @param limit how many to return; the admin UI only ever wants the most recent handful
	 * @returns {Promise<Job[]>}
	 */
	public async getJobs(query: {} = {}, limit = 25): Promise<Job[]> {
		const records = await this.readRecords(this.JOBCOLL, QueryKind.FAST, false, query, { createdAt: -1 });
		return records.slice(0, limit) as Job[];
	}

	/**
	 * Upsert on Job.id.
	 *
	 * @param record
	 * @returns {Promise<boolean>}
	 */
	public async writeJob(record: Job): Promise<boolean> {
		const exists = await this.getJob(record.id);
		if (exists === null) {
			return await this.writeRecord(this.JOBCOLL, record);
		}
		return await this.updateRecord(this.JOBCOLL, { id: record.id }, record);
	}

	/**
	 * @param kind which job the watermark belongs to
	 * @param key the job-scoped identifier for the unit of work
	 * @returns {Promise<T | null>} the caller's kind-specific watermark type
	 */
	public async getJobWatermark<T extends JobWatermark>(kind: string, key: string): Promise<T | null> {
		return (await this.readSingleRecord(this.JOBWATERMARKCOLL, { kind: kind, key: key })) as T;
	}

	/**
	 * Every watermark a job kind has written, for a job that checks many units of work in one run:
	 * one read here replaces a getJobWatermark per unit.
	 *
	 * @param kind which job the watermarks belong to
	 * @returns {Promise<T[]>} the caller's kind-specific watermark type
	 */
	public async getJobWatermarks<T extends JobWatermark>(kind: string): Promise<T[]> {
		return (await this.readRecords(this.JOBWATERMARKCOLL, QueryKind.FAST, false, { kind: kind })) as T[];
	}

	/**
	 * Upsert on (kind, key). The extra fields a job kind carries are stored verbatim; this does not
	 * interpret them.
	 *
	 * @param record
	 * @returns {Promise<boolean>}
	 */
	public async writeJobWatermark(record: JobWatermark): Promise<boolean> {
		const query = { kind: record.kind, key: record.key };
		const exists = await this.getJobWatermark(record.kind, record.key);
		if (exists === null) {
			return await this.writeRecord(this.JOBWATERMARKCOLL, record);
		}
		return await this.updateRecord(this.JOBWATERMARKCOLL, query, record);
	}

	/**
	 * The most recent audit events for a label, newest first. Audit records
	 * are written from many places but never read back in Classy, so this
	 * exists for tests and for post-hoc analysis where needed.
	 *
	 * @param label
	 * @param limit
	 * @returns {Promise<AuditEvent[]>}
	 */
	public async getAudits(label: string, limit: number = 10): Promise<AuditEvent[]> {
		const records = (await this.readRecords(this.AUDITCOLL, QueryKind.FAST, false, { label: label }, { timestamp: -1 })) as AuditEvent[];
		return records.slice(0, limit);
	}

	public async writeAudit(label: AuditLabel, personId: string, before: any, after: any, custom: any): Promise<boolean> {
		const isEmpty = function (obj: any): boolean {
			if (typeof obj === "undefined" || obj === null) {
				return true;
			}
			return Object.keys(obj).length === 0 && obj.constructor === Object;
		};

		try {
			Log.trace(
				"DatabaseController::writeAudit( " +
					label +
					", " +
					personId +
					", hasBefore: " +
					!isEmpty(before) +
					", hasAfter: " +
					!isEmpty(after) +
					" ) - start"
			);

			let finalLabel = label + "_";
			if (isEmpty(before) === true && isEmpty(after) === true) {
				// is an action, no postfix
				finalLabel = label;
			} else if (isEmpty(before) === true) {
				finalLabel = finalLabel + "CREATE";
			} else if (isEmpty(after) === true) {
				finalLabel = finalLabel + "DELETE";
			} else {
				finalLabel = finalLabel + "UPDATE";
			}
			const auditRecord: AuditEvent = {
				label: finalLabel,
				timestamp: Date.now(),
				personId: personId,
				before: before,
				after: after,
				custom: custom,
			};
			return await this.writeRecord(this.AUDITCOLL, auditRecord);
		} catch (err) {
			// never want this to mess with whatever called it; eat all errors
			Log.error("DatabaseController::writeAudit(..) - ERROR: " + err.message);
			return false;
		}
	}

	public async writeRepository(record: Repository): Promise<boolean> {
		if (record.custom === null) {
			record.custom = {}; // make sure this always exists
		}
		const existingRepo = await this.getRepository(record.id);
		if (existingRepo === null) {
			return await this.writeRecord(this.REPOCOLL, record);
		} else {
			const query = { id: record.id };
			return await this.updateRecord(this.REPOCOLL, query, record);
		}
	}

	public async writeRecord(colName: string, record: {}): Promise<boolean> {
		Log.trace("DatabaseController::writeRecord( " + colName + ", ...) - writing");
		// Log.trace("DatabaseController::writeRecord(..) - col: " + colName + "; record: " + JSON.stringify(record));
		try {
			const collection = await this.getCollection(colName, QueryKind.WRITE);
			const copy = Object.assign({}, record);
			await collection.insertOne(copy);
			// Log.trace("DatabaseController::writeRecord(..) - write complete");
			return true;
		} catch (err) {
			Log.error("DatabaseController::writeRecord(..) - ERROR: " + err);
			return false;
		}
	}

	public async updateRecord(colName: string, query: {}, record: {}): Promise<boolean> {
		// NOTE: the record itself is not logged; auth records hold session tokens
		Log.trace("DatabaseController::updateRecord( " + colName + ", ...) - start");
		try {
			const collection = await this.getCollection(colName, QueryKind.WRITE);
			const copy = Object.assign({}, record);
			const res = await collection.replaceOne(query, copy); // copy was record
			Log.trace("DatabaseController::updateRecord(..) - write complete; res: " + JSON.stringify(res));
			return true;
		} catch (err) {
			Log.error("DatabaseController::updateRecord(..) - ERROR: " + err);
			return false;
		}
	}

	/**
	 * Returns a ready-to-use `collection` object from MongoDB.
	 *
	 * Usage:
	 *
	 *   (await getCollection("users")).find().toArray().then( ... )
	 */
	public async getCollection(collectionName: string, queryKind?: QueryKind): Promise<Collection> {
		try {
			let db;
			if (typeof queryKind === "undefined" || queryKind === null) {
				db = await this.open(QueryKind.FAST);
			} else if (queryKind === QueryKind.SLOW) {
				db = await this.open(QueryKind.SLOW);
			} else {
				db = await this.open(QueryKind.FAST);
			}

			return db.collection(collectionName);
		} catch (err) {
			// This used to process.exit(-1). A connect that missed the (then 500ms) server-selection
			// window on a lazily-opened pool took the whole portal down, dropping every in-flight
			// request -- including AutoTest result POSTs -- and the log blamed Mongo when Mongo was
			// fine. Throwing lets the one request answer 500 and the process live to serve the next.
			Log.error("DatabaseController::getCollection( " + collectionName + " ) - Mongo unreachable; ERROR: " + err.message);
			throw new Error("Database unavailable: " + err.message);
		}
	}

	public async clearData(): Promise<void> {
		Log.warn("DatabaseController::clearData() - start (WARNING: ONLY USE THIS FOR DEBUGGING!)");

		const configName = Config.getInstance().getProp(ConfigKey.name);
		Log.warn("DatabaseController::clearData() - name: " + configName);

		if (configName === ConfigCourses.classytest) {
			// NOTE: can only delete data if the current instance is the main test instance
			// This prevents us from running the tests in production by accident and wiping the database

			const cols = [
				this.PERSONCOLL,
				this.GRADECOLL,
				this.RESULTCOLL,
				this.TEAMCOLL,
				this.DELIVCOLL,
				this.REPOCOLL,
				this.AUTHCOLL,
				this.COURSECOLL,
				this.AUDITCOLL,
				this.JOBCOLL,
				this.JOBWATERMARKCOLL,
				this.HANDBACKCOLL,
			];

			for (const col of cols) {
				Log.info("DatabaseController::clearData() - removing data for collection: " + col);
				const collection = await this.getCollection(col);
				await collection.deleteMany({});
			}
			Log.info("DatabaseController::clearData() - data removed");

			await this.initDatabase();
			Log.info("DatabaseController::clearData() - database reset with initial objects");
		} else {
			throw new Error("DatabaseController::clearData() - can only be called on test configurations");
		}
		return;
	}

	/**
	 * Perform a query on a collection. Support is provided for limiting the number of results returned,
	 * as all results are often not needed, but in busy courses the number of records can exceed 100,000
	 * which can take way too long to return.
	 *
	 * @param {string} column
	 * @param {QueryKind} kind this is the kind of query ("slow", "write", or null)
	 * @param {boolean} limitResults whether the full result list should be returned or just a subset
	 * @param {{}} query send {} if all results for that column are wanted
	 * @param {{}} sort send only if a specific ordering is required
	 * @returns {Promise<any[]>} An array of objects
	 */
	public async readRecords(
		column: string,
		kind: QueryKind,
		limitResults: boolean,
		query: {},
		sort?: {},
		opts: ReadOptions = {}
	): Promise<any[]> {
		try {
			if (typeof sort === "undefined") {
				Log.trace("DatabaseController::readRecords( " + column + ", " + JSON.stringify(query) + " ) - start");
			} else {
				Log.trace("DatabaseController::readRecords( " + column + ", " + JSON.stringify(query) + ", " + JSON.stringify(sort) + " ) - start");
			}

			let LIMITS = 999999999;
			if (limitResults === true) {
				LIMITS = 400;
				Log.trace("DatabaseController::readRecords( " + column + ", ... ) - limited results query");
			}
			if (typeof opts.limit === "number") {
				LIMITS = opts.limit;
			}

			const start = Date.now();
			const col = await this.getCollection(column, kind);

			// mongo query to find the most recent document for each team
			// the driver applies sort before limit whatever order they are chained in, so a limit
			// here always means "the first N in this sort order"
			let cursor = (col as any).find(query);
			if (typeof sort !== "undefined") {
				cursor = cursor.sort(sort);
			}
			if (typeof opts.projection !== "undefined") {
				cursor = cursor.project(opts.projection);
			}
			const records: any[] = await cursor.limit(LIMITS).toArray();

			if (records === null || records.length === 0) {
				Log.trace(
					"DatabaseController::readRecords(..) - done; no records found for: " +
						JSON.stringify(query) +
						" in: " +
						column +
						"; took: " +
						Util.took(start)
				);
				return [];
			} else {
				for (const r of records) {
					delete r._id; // remove the record id, just so we cannot use it
				}
				Log.trace(
					"DatabaseController::readRecords(..) - done; query: " +
						JSON.stringify(query) +
						"; # records: " +
						records.length +
						". took: " +
						Util.took(start)
				);
				return records;
			}
		} catch (err) {
			Log.error("DatabaseController::readRecords(..) - ERROR: " + err);
		}
		return [];
	}

	public async getHandbacksForPerson(personId: string): Promise<Handback[]> {
		const records = (await this.readRecords(this.HANDBACKCOLL, QueryKind.FAST, false, { personId: personId })) as Handback[];
		Log.trace("DatabaseController::getHandbacksForPerson( " + personId + " ) - #: " + records.length);
		return records;
	}

	public async getHandbacksForDeliverable(delivId: string): Promise<Handback[]> {
		const records = (await this.readRecords(this.HANDBACKCOLL, QueryKind.FAST, false, { delivId: delivId })) as Handback[];
		Log.trace("DatabaseController::getHandbacksForDeliverable( " + delivId + " ) - #: " + records.length);
		return records;
	}

	public async getHandback(delivId: string, personId: string, fileName: string): Promise<Handback | null> {
		const record = (await this.readSingleRecord(this.HANDBACKCOLL, {
			delivId: delivId,
			personId: personId,
			fileName: fileName,
		})) as Handback;
		Log.trace("DatabaseController::getHandback( " + delivId + ", " + personId + ", " + fileName + " ) - found: " + (record !== null));
		return record;
	}

	/**
	 * One record per (deliverable, person, file name); writing the same name again replaces it.
	 */
	public async writeHandback(record: Handback): Promise<boolean> {
		Log.trace("DatabaseController::writeHandback( " + record.delivId + ", " + record.personId + ", " + record.fileName + " ) - start");
		const query = { delivId: record.delivId, personId: record.personId, fileName: record.fileName };
		const existing = await this.readSingleRecord(this.HANDBACKCOLL, query);
		if (existing === null) {
			return await this.writeRecord(this.HANDBACKCOLL, record);
		}
		return await this.updateRecord(this.HANDBACKCOLL, query, record);
	}

	public async deleteHandback(record: Handback): Promise<boolean> {
		Log.trace("DatabaseController::deleteHandback( " + record.delivId + ", " + record.personId + ", " + record.fileName + " ) - start");
		return await this.deleteRecord(this.HANDBACKCOLL, {
			delivId: record.delivId,
			personId: record.personId,
			fileName: record.fileName,
		});
	}

	public async writeAuth(record: Auth): Promise<boolean> {
		Log.trace("DatabaseController::writeAuth( " + record.personId + ", ... ) - start");
		const auth = (await this.readSingleRecord(this.AUTHCOLL, { personId: record.personId })) as Auth;
		if (auth === null) {
			return await this.writeRecord(this.AUTHCOLL, record);
		} else {
			const query = { personId: record.personId };
			return await this.updateRecord(this.AUTHCOLL, query, record);
		}
	}

	/**
	 * Find all results for a given <repoId, delivId>. This result list is not pruned,
	 * all results are returned.
	 *
	 * NOTE: These are _all_ results, the deliverable deadlines are not considered.
	 *
	 * @param delivId
	 * @param repoId
	 */
	public async getResults(delivId: string, repoId: string): Promise<Result[]> {
		const start = Date.now();
		Log.trace("DatabaseController::getResults( " + delivId + ", " + repoId + " ) - start");
		const latestFirst = { "input.target.timestamp": -1 }; // most recent first
		const results = (await this.readRecords(
			this.RESULTCOLL,
			QueryKind.SLOW,
			false,
			{ delivId: delivId, repoId: repoId },
			latestFirst
		)) as Result[];
		for (const result of results) {
			if (typeof (result.input as any).pushInfo !== "undefined" && typeof result.input.target === "undefined") {
				// this is a backwards compatibility step that can disappear in 2019 (except for sdmm which will need further changes)
				result.input.target = (result.input as any).pushInfo;
			}
		}

		Log.trace(
			"DatabaseController::getResults( " + delivId + ", " + repoId + " ) - done; #: " + results.length + "; took: " + Util.took(start)
		);

		return results;
	}

	/**
	 * Find all results for a given repoId. This is especially useful to get a complete list of all results for a repo,
	 * given that optimizations in the broader getResults* methods often prune results to enable better performance.
	 *
	 * NOTE: These are _all_ results, the deliverable deadlines are not considered.
	 *
	 * @param repoId
	 */
	public async getResultsForRepo(repoId: string, opts: ReadOptions = {}): Promise<Result[]> {
		const start = Date.now();
		Log.trace("DatabaseController::getResultsForRepo( " + repoId + " ) - start");

		const latestFirst = { "input.target.timestamp": -1 }; // most recent first
		const results = (await this.readRecords(this.RESULTCOLL, QueryKind.SLOW, false, { repoId: repoId }, latestFirst, opts)) as Result[];
		for (const result of results) {
			if (typeof (result.input as any).pushInfo !== "undefined" && typeof result.input.target === "undefined") {
				// this is a backwards compatibility step that can disappear in 2019 (except for sdmm which will need further changes)
				result.input.target = (result.input as any).pushInfo;
			}
		}

		Log.trace("DatabaseController::getResultsForRepo( " + repoId + " ) - done; #: " + results.length + "; took: " + Util.took(start));

		return results;
	}

	/**
	 * Find all results for a given delivId, latest first. Unlike getResultsForDeliverable this is not pruned to one
	 * row per repo, so it is for callers that filter further and need every row that survives -- one person's
	 * submissions, say, which for a PrairieLearn course all share a repoId (the assessment instance).
	 *
	 * NOTE: These are _all_ results, the deliverable deadlines are not considered.
	 *
	 * @param delivId
	 */
	public async getAllResultsForDeliverable(delivId: string, opts: ReadOptions = {}): Promise<Result[]> {
		const start = Date.now();
		Log.trace("DatabaseController::getAllResultsForDeliverable( " + delivId + " ) - start");

		// served by the delivIdTs index: match and order with no in-memory sort
		const latestFirst = { "input.target.timestamp": -1 }; // most recent first
		const results = (await this.readRecords(this.RESULTCOLL, QueryKind.SLOW, false, { delivId: delivId }, latestFirst, opts)) as Result[];
		for (const result of results) {
			if (typeof (result.input as any).pushInfo !== "undefined" && typeof result.input.target === "undefined") {
				// this is a backwards compatibility step that can disappear in 2019 (except for sdmm which will need further changes)
				result.input.target = (result.input as any).pushInfo;
			}
		}

		Log.trace(
			"DatabaseController::getAllResultsForDeliverable( " + delivId + " ) - done; #: " + results.length + "; took: " + Util.took(start)
		);

		return results;
	}

	/**
	 * For a given deliverable, find the most recent result for each <repoId, delivId> tuple. The repoId restriction
	 * exists because in large terms the results collection can be quite large and ends up being too slow to retrieve.
	 * But this version is better than just retrieving the last 400 results because it means the results and dashboard
	 * views will always have at least one row for each repo. This query only includes one row per repoId, to see all
	 * the results for a given repoId, use getResultsForRepo; for every row of the deliverable, getAllResultsForDeliverable.
	 *
	 * NOTE: These are _all_ results, the deliverable deadlines are not considered.
	 *
	 * @param delivId
	 */
	public async getResultsForDeliverable(delivId: string, projection?: ReadOptions["projection"]): Promise<Result[]> {
		const start = Date.now();
		Log.trace("DatabaseController::getResultsForDeliverable( " + delivId + " ) - start");

		// $match then $sort, at the head of the pipeline, is what the delivIdTs index serves: the
		// winning plan is an IXSCAN on it with no SORT stage, where the delivId index alone needed
		// an in-memory sort of every result for the deliverable.
		//
		// $group keeps only the _id of the newest result per repo, and the documents are fetched in a
		// second query. It used to keep the whole document ($first: "$$ROOT"), which made the group
		// stage hold one full result per repo: once results carried archived grader payloads and
		// submitted files that passed the 100 MB a $group may use and the dashboard failed with
		// "Exceeded memory limit for $group". Ids are a few bytes each, so the stage now stays small
		// however large the results get; allowDiskUse is a backstop, not the plan.
		const pipeline: object[] = [
			{ $match: { delivId: delivId } },
			{ $sort: { "input.target.timestamp": -1 } },
			{
				$group: {
					_id: { delivId: "$delivId", repoId: "$repoId" },
					id: { $first: "$_id" },
				},
			},
		];

		const col = await this.getCollection(this.RESULTCOLL, QueryKind.FAST);
		const newest: any[] = await (col as any).aggregate(pipeline, { allowDiskUse: true }).toArray();
		const ids = newest.map((n) => n.id);

		// the projection applies here, so the result documents are trimmed as they are read rather
		// than after being buffered
		const findOptions: any = typeof projection !== "undefined" ? { projection: projection } : {};
		const records: any[] = ids.length === 0 ? [] : await (col as any).find({ _id: { $in: ids } }, findOptions).toArray();
		// newest first, which is the order the sort above established and $in does not preserve
		records.sort((a, b) => (b?.input?.target?.timestamp ?? 0) - (a?.input?.target?.timestamp ?? 0));

		if (records === null || records.length === 0) {
			Log.trace("DatabaseController::readRecords(..) - done; no records found");
			return [];
		} else {
			for (const r of records) {
				delete r._id; // remove the record id, just so we cannot use it
			}
			Log.trace("DatabaseController::readRecords(..) - done; # records: " + records.length + ". took: " + Util.took(start));
		}

		Log.trace(
			"DatabaseController::getResultsForDeliverable( " + delivId + " ) - done; #: " + records.length + "; took: " + Util.took(start)
		);

		return records;
	}

	/**
	 * Find the result for a given <deliverable, repo, SHA> tuple or null if such a result does not exist.
	 *
	 * @param delivId
	 * @param repoId
	 * @param sha
	 * @param ref the branch reference; if null, it is not considered
	 */
	public async getResult(delivId: string, repoId: string, sha: string, ref: string | null): Promise<Result | null> {
		const results = (await this.getResults(delivId, repoId)) as Result[];
		let result = null;
		for (const res of results) {
			if (ref !== null && ref === res?.input?.target?.ref && res.commitSHA === sha) {
				// if the ref is specified, match that too
				result = res;
			} else if (res.commitSHA === sha) {
				// there should only be one of these <delivId, SHA> tuples, but if there are more than one this will return the last one
				result = res;
			}
		}

		if (result === null) {
			Log.trace("DatabaseController::getResult( " + delivId + ", " + repoId + ", " + Util.shaHuman(sha) + " ) - result not found");
		}
		return result;
	}

	/**
	 * Gets the result for a commit and a deliverable. Only returns one record because multiple executions on the same <SHA, delivId>
	 * tuple cause the db record to be updated.
	 *
	 * @param {string} commitURL
	 * @param {string} delivId
	 * @returns {Promise<Result>}
	 */
	public async getResultFromURL(commitURL: string, delivId: string): Promise<Result | null> {
		// return await this.readSingleRecord(this.RESULTCOLL, {commitURL: commitURL, delivId: delivId}) as Result;
		const records = (await this.readRecords(this.RESULTCOLL, QueryKind.FAST, false, {
			commitURL: commitURL,
			delivId: delivId,
		})) as Result[];

		if (records.length > 1) {
			// This should not happen, but we want to know for sure
			Log.warn("DatabaseController::getResultFromURL( " + commitURL + ", " + delivId + " ) - multiple results returned");
		}
		if (records.length > 0) {
			return records[0];
		}
		return null;
	}

	/**
	 * Whether a commit has been graded for any of these repositories.
	 */
	public async hasResultForCommit(commitSHA: string, repoIds: string[]): Promise<boolean> {
		const query = { commitSHA: commitSHA, repoId: { $in: repoIds } };
		const found = await this.readRecords(this.RESULTCOLL, QueryKind.FAST, false, query, undefined, { projection: { repoId: 1 }, limit: 1 });
		return found.length > 0;
	}

	private async deleteRecord(colName: string, query: {}): Promise<boolean> {
		Log.trace("DatabaseController::deleteRecord( " + colName + ", " + JSON.stringify(query) + " ) - start");
		try {
			const collection = await this.getCollection(colName);
			const res = await collection.deleteOne(query);
			Log.trace("DatabaseController::deleteRecord(..) - delete complete; result: " + JSON.stringify(res));
			return true;
		} catch (err) {
			Log.error("DatabaseController::deleteRecord(..) - ERROR: " + err);
			return false;
		}
	}

	/**
	 * Perform a query and return a single record. If the query matches more than one record, the first is
	 * returned; if no records are found, null is returned.
	 *
	 * @param {string} column
	 * @param {{}} query
	 * @returns {Promise<{} | null>}
	 */
	private async readSingleRecord(column: string, query: {}): Promise<{} | null> {
		try {
			// Log.trace("DatabaseController::readSingleRecord( " + column + ", " + JSON.stringify(query) + " ) - start");
			const col = await this.getCollection(column, QueryKind.FAST);

			const records: any[] = await (col as any).find(query).toArray();
			if (records === null || records.length === 0) {
				// Log.trace("DatabaseController::readSingleRecord(..) - done; no records found; took: " + Util.took(start));
				return null;
			} else {
				// Log.trace("DatabaseController::readSingleRecord(..) - done; # records: " +
				// records.length + "; took: " + Util.took(start));
				const record = records[0];
				delete record._id; // remove the record id, just so we cannot use it
				return record;
			}
		} catch (err) {
			Log.error("DatabaseController::readSingleRecord(..) - ERROR: " + err);
			return null;
		}
	}

	/**
	 * Internal use only, do not use this method; use getCollection instead.
	 *
	 * @returns {Promise<Db>}
	 */
	private async open(kind: string): Promise<Db> {
		try {
			// Log.trace("DatabaseController::open() - start");
			let db;
			if (kind === QueryKind.SLOW) {
				db = this.slowDb;
			} else if (kind === QueryKind.WRITE) {
				db = this.writeDb;
			} else {
				db = this.db;
			}

			if (db === null) {
				// just use Config.name for the db (use a test org name if you want to avoid tests wiping data!!)
				const dbName = Config.getInstance().getProp(ConfigKey.name).trim(); // make sure there are no extra spaces in config
				const dbHost = Config.getInstance().getProp(ConfigKey.mongoUrl).trim(); // make sure there are no extra spaces in config

				Log.trace("DatabaseController::open() - db null; making new connection to: _" + dbName + "_");
				// 500ms was tight enough that a busy Mongo tripped it; the driver default is 30s. 5s
				// still fails fast when Mongo is actually down, without failing on a slow second.
				const client = await MongoClient.connect(dbHost, { serverSelectionTimeoutMS: 5000 });
				if (kind === "slow") {
					Log.trace("DatabaseController::open() - creating slowDb");
					this.slowDb = await client.db(dbName);
					db = this.slowDb;
				} else if (kind === QueryKind.WRITE) {
					Log.trace("DatabaseController::open() - creating writeDb");
					this.writeDb = await client.db(dbName);
					db = this.writeDb;
				} else {
					Log.trace("DatabaseController::open() - creating standard db");
					this.db = await client.db(dbName);
					db = this.db;

					// ensure required records / indexes exist
					await this.initDatabase();
				}

				Log.trace("DatabaseController::open() - db null; new connection made");
			}
			// Log.trace("DatabaseController::open() - returning db");
			return db;
		} catch (err) {
			Log.error("DatabaseController::open() - ERROR: " + err);
			Log.error(
				"DatabaseController::open() - ERROR: Host probably does not have a database configured " +
					"and running (see README.md if this is a test instance)."
			);
		}
	}

	/**
	 * Collect any actions that need to happen when a database is first opened.
	 *
	 * This can include objects or indexes that must be created.
	 */
	private async initDatabase() {
		try {
			if (this.db === null) {
				throw new Error("DatabaseController::initDatabase() cannot be called before db is set");
			}

			// create indexes if they do not exist (idempotent operation; even if index exists this is ok)
			// https://stackoverflow.com/a/35020346

			// results needs a timestamp index because it gets to be too long to iterate through all records (32MB result limit)
			let coll = await this.getCollection(this.RESULTCOLL);
			await coll.createIndex(
				{
					"input.target.timestamp": -1,
				},
				{ name: "ts" }
			);

			// results needs a delivId index because we often query by delivId
			await coll.createIndex(
				{
					delivId: 1,
				},
				{ name: "delivId" }
			);
			// results needs a repoId index because we often query by repoId
			await coll.createIndex(
				{
					repoId: 1,
				},
				{ name: "repoId" }
			);
			await coll.createIndex(
				{
					repoId: 1,
					delivId: 1,
				},
				{ name: "delivAndRepoIds" }
			);
			// The Results and Dashboard pages read one deliverable latest-first. The delivId index
			// above serves the match but not the order, so every result for the deliverable was
			// sorted in memory before the per-repo grouping; this one returns them already in order.
			// NOTE: on an existing course the first start after this ships builds it, once.
			await coll.createIndex(
				{
					delivId: 1,
					"input.target.timestamp": -1,
				},
				{ name: "delivIdTs" }
			);

			// grades needs indexes because we group on <personId, delivId> tuples
			coll = await this.getCollection(this.GRADECOLL);
			await coll.createIndex(
				{
					personId: 1,
				},
				{ name: "personId" }
			);
			await coll.createIndex(
				{
					delivId: 1,
				},
				{ name: "delivId" }
			);
			await coll.createIndex(
				{
					delivId: 1,
					repoId: 1,
				},
				{ name: "delivAndRepoIds" }
			);

			// watermarks are looked up and saved by <kind, key>; a job writes one per unit of work,
			// so without this every one of those is a scan of everything the job has ever recorded
			coll = await this.getCollection(this.JOBWATERMARKCOLL);
			await coll.createIndex(
				{
					kind: 1,
					key: 1,
				},
				{ name: "kindKey" }
			);

			// Make sure required Team objects exist.
			// Cannot use TeamController because this would cause an infinite loop since
			// TeamController uses this code to get the database instance.
			let teamName = TeamController.ADMIN_NAME;
			let team = await this.getTeam(teamName);
			if (team === null) {
				const newTeam: Team = {
					id: teamName,
					delivId: null, // null for special teams
					githubId: null, // to be filled in later
					gitHubStatus: TeamStatus.NOT_CREATED, // to be filled in later
					URL: null, // to be filled in later
					personIds: [], // empty for special teams
					// repoName:  null, // null for special teams
					// repoUrl:   null,
					custom: {},
				};
				await this.writeTeam(newTeam);
			}
			teamName = TeamController.STAFF_NAME;
			team = await this.getTeam(teamName);
			if (team === null) {
				const newTeam: Team = {
					id: teamName,
					delivId: null, // null for special teams
					githubId: null, // to be filled in later
					gitHubStatus: TeamStatus.NOT_CREATED, // to be filled in later
					URL: null, // to be filled in later
					personIds: [], // empty for special teams
					// repoName:  null, // null for special teams
					// repoUrl:   null,
					custom: {},
				};
				await this.writeTeam(newTeam);
			}
			teamName = "students";
			team = await this.getTeam(teamName);
			if (team === null) {
				const newTeam: Team = {
					id: teamName,
					delivId: null, // null for special teams
					githubId: null, // to be filled in later
					gitHubStatus: TeamStatus.NOT_CREATED, // to be filled in later
					URL: null, // to be filled in later
					personIds: [], // empty for special teams
					// repoName:  null, // null for special teams
					// repoUrl:   null,
					custom: {},
				};
				await this.writeTeam(newTeam);
			}

			// last, and after the team bootstrap above, so a duplicate-laden collection cannot stop
			// the admin/staff/students teams from being created
			await this.ensureUniqueIdIndexes();
		} catch (err) {
			Log.error("DatabaseController::initDatabase() - ERROR: " + err.message);
		}
	}

	/**
	 * A unique index on `id` for each collection that is keyed by one.
	 *
	 * Every write path is check-then-write, so two concurrent writers (two classlist jobs, say)
	 * could both see "absent" and both insert; readSingleRecord then returns whichever document
	 * Mongo hands back first and edits land on the shadow copy. The index makes the second insert
	 * fail loudly instead.
	 *
	 * NOTE: createIndex() with unique:true refuses if duplicates already exist. That is checked
	 * first, per collection, so a database that already has duplicates logs exactly which ids are
	 * doubled and carries on without the index, rather than failing startup or hiding it.
	 */
	private async ensureUniqueIdIndexes(): Promise<void> {
		for (const collName of [this.PERSONCOLL, this.REPOCOLL, this.TEAMCOLL, this.DELIVCOLL]) {
			try {
				const coll = await this.getCollection(collName);
				const dupes = await coll
					.aggregate([{ $group: { _id: "$id", n: { $sum: 1 } } }, { $match: { n: { $gt: 1 } } }, { $limit: 20 }])
					.toArray();
				if (dupes.length > 0) {
					Log.error(
						"DatabaseController::ensureUniqueIdIndexes() - " +
							collName +
							" has duplicate ids; unique index NOT created. Duplicated: " +
							JSON.stringify(dupes.map((d: any) => d._id))
					);
					continue;
				}
				await coll.createIndex({ id: 1 }, { name: "uniqueId", unique: true });
			} catch (err) {
				Log.error("DatabaseController::ensureUniqueIdIndexes() - " + collName + " - ERROR: " + err.message);
			}
		}
	}
}

/**
 * Narrows a bulk read, for callers that render a summary rather than whole records.
 *
 * Every field is optional and omitting the argument changes nothing: reads still return full
 * documents with no limit. PrairieLearnAgent, the database validator, and course scripts such as
 * cs310's AllResults extractor all read results that way and depend on it.
 */
export interface ReadOptions {
	/**
	 * Mongo projection. All 1 includes only those fields (plus _id, which is stripped); all 0 returns
	 * everything but them. MongoDB refuses a mix.
	 */
	projection?: { [field: string]: 0 | 1 };
	/** Stop after this many documents, in the read's own sort order. */
	limit?: number;
}

export enum QueryKind {
	FAST = "fast",
	SLOW = "slow",
	WRITE = "write",
}
