#!/usr/bin/env node
// CDK entry point. Settings come from deploy/.env.prod (or STYLER_ENV_FILE).
import { buildApp } from "../lib/app.ts";
import { loadConfig } from "../lib/config.ts";

buildApp(loadConfig()).app.synth();
