# Security Policy

This policy covers WebOrca: the web app and server in `wasm/`, and the changes this repository makes to OrcaSlicer.

## Report a vulnerability

Please report it privately on this repository's [security advisory page](https://github.com/nozamdavid/weborca/security/advisories/new).
You need a GitHub account. Only you and the maintainers can see the report. Please don't open a public issue or
pull request for it.

Include:

- what an attacker can do, and who is affected
- the version, commit or address you tested, and the browser
- the steps to reproduce it, with a sample file if one is needed
- the server settings that matter, such as the printer clouds or the alpha gate

Leave out real passwords, tokens and printer addresses. Test only on your own server, accounts and printers.

We answer in the advisory, tell you whether we can confirm the problem, and publish the advisory together with the
fix. Tell us there if you want to be credited.

## Problems in other projects

- A problem that also exists in the desktop app belongs to OrcaSlicer. Follow its [security policy](https://github.com/OrcaSlicer/OrcaSlicer/security/policy). If it affects WebOrca too, report it here as well, so that we can take over the fix.
- Report a problem in a library to the library's maintainers.
