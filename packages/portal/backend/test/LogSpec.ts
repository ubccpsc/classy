import Log, { LogLevel } from "@common/Log";
import { expect } from "chai";
import "mocha";

import "@common/GlobalSpec"; // load first

describe("Log", function () {
	const level = Log.Level;
	const configured = process.env.LOG_LEVEL;

	afterEach(function () {
		process.env.LOG_LEVEL = configured;
		Log.Level = level;
	});

	/** The level a process starts at with this LOG_LEVEL in its environment. */
	function startingLevel(value: string | undefined): LogLevel {
		if (typeof value === "undefined") {
			delete process.env.LOG_LEVEL;
		} else {
			process.env.LOG_LEVEL = value;
		}
		Log.Level = undefined; // as it is before the level is first read
		return Log.parseLogLevel();
	}

	it("Should use the configured level.", function () {
		expect(startingLevel("TRACE")).to.equal(LogLevel.TRACE);
		expect(startingLevel("warn")).to.equal(LogLevel.WARN);
	});

	it("Should not log at TRACE when the level is missing or mistyped.", function () {
		// TRACE is the most detailed level; a deployment has to ask for it
		for (const value of [undefined, "", "VERBOSE"]) {
			expect(startingLevel(value), JSON.stringify(value)).to.equal(LogLevel.INFO);
		}
	});
});
