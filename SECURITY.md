# Security policy

MavCraft GCS talks to aircraft, so we take security reports seriously.

## Supported versions

Only the latest stable release and the current pre-release get security fixes. Please update before reporting.

## Reporting a vulnerability

**Don't open a public issue.** Email **support@uavmatrix.com** with "Security" in the subject, or use GitHub's [private vulnerability reporting](https://github.com/uavmatrix/mavcraft/security/advisories/new).

Include:

- what the issue is and what an attacker could do with it,
- steps to reproduce, or a proof of concept,
- the MavCraft version, operating system and, if relevant, autopilot firmware.

We aim to reply within 3 working days, and to agree a fix and disclosure date with you. We credit reporters in the release notes unless you'd rather stay anonymous.

## Scope

In scope: the MavCraft app, its update mechanism, and the code in this repository.

Out of scope: weaknesses in the MAVLink protocol itself (for example unsigned links; use MAVLink signing), autopilot firmware, and third-party services such as map tile providers. Please report those to their projects.
