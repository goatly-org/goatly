#!/usr/bin/env node
// inspect a goatly logfile node datastore saved on disk: goatly-devtools --help
import { main } from "../dist/cli.js"

process.exitCode = await main(process.argv.slice(2))
