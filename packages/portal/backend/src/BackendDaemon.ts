/**
 * Created by rtholmes on 2018-02-23.
 */

import Config from "@common/Config";
import Log from "@common/Log";
import { Secrets } from "@common/Secrets";

import { HandbackController } from "./controllers/HandbackController";
import BackendServer from "./server/BackendServer";

export class BackendDaemon {
	private server: BackendServer = null;

	public constructor() {
		Log.info("BackendDaemon::<init> - start");
		//  App.config = <IConfig>Config;
	}

	public async start(): Promise<boolean> {
		Log.info("BackendDaemon::start() - start");

		// placeholder or guessable secrets (.env.sample's values, a short AUTOTEST_SECRET) are not run with
		const problems = Secrets.configProblems();
		if (problems.length > 0) {
			Log.error("BackendDaemon::start() - refusing to start; fix these in .env: " + problems.join("; "));
			return false;
		}

		// worth knowing at deploy time, not when someone first hands back a midterm; only a warning,
		// since a course that hands nothing back is not affected
		const handbackProblem = HandbackController.storageProblem();
		if (handbackProblem !== null) {
			Log.warn("BackendDaemon::start() - " + handbackProblem);
		}

		// handle any config changes (specifically dev vs prod)
		if (this.server === null) {
			this.server = new BackendServer(true); // RELEASE: param should be true
		}

		try {
			await this.server.start();
			Log.info("BackendDaemon::start() - server started");
			return true;
		} catch (err) {
			Log.info("BackendDaemon::start() - server staring - ERROR: " + err);
			return false;
		}
	}

	public async stop(): Promise<boolean> {
		Log.info("BackendDaemon::stop() - start");

		// handle any config changes (specifically dev vs prod)
		if (this.server !== null) {
			return this.server
				.stop()
				.then(function () {
					Log.info("BackendDaemon::stop() - server stopped");
					return true;
				})
				.catch(function (err) {
					Log.info("BackendDaemon::stop() - server stopping - ERROR: " + err);
					return false;
				});
		} else {
			Log.info("BackendDaemon::stop() - server not defined");
			return false;
		}
	}
}

// This ends up starting the whole system
Log.info("BackendDaemon - starting");
Config.getInstance();
const app = new BackendDaemon();
app
	.start()
	.then(function (success) {
		if (success === true) {
			Log.info("BackendDaemon - start success");
		} else {
			Log.info("BackendDaemon - start failure");
		}
	})
	.catch(function (err) {
		Log.info("BackendDaemon - start ERROR: " + err);
	});

// Unhandled rejection checking code; this is not great, but is better than being surprised
Log.info("BackendDaemon - registering unhandled rejection");
process.on("unhandledRejection", (reason) => {
	// , p
	try {
		Log.error("BackendDaemon - unhandled promise"); // in case next line fails
		// console.log("BackendDaemon - unhandled rejection at: ", p, "; reason:", reason);
		Log.error("BackendDaemon - unhandled promise: " + JSON.stringify(reason));
	} catch (_err) {
		// eat any error
	}
});
Log.info("BackendDaemon - registering unhandled rejection; done");
// Promise.reject("foo");
