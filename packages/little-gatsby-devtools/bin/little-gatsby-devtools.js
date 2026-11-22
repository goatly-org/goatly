#!/usr/bin/env node
// inspect a little-gatsby logfile node datastore saved on disk: little-gatsby-devtools --help
import { main } from "../dist/cli.js"

process.exitCode = await main(process.argv.slice(2))
