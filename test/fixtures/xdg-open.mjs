#!/usr/bin/env node
const response = await fetch(process.argv[2]);
await response.text();
if (!response.ok) process.exitCode = 1;
