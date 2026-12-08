---
layout: article
title: Frequently Asked SASjs Server Questions
description: Common questions and answers when working with SASjs Server
---

# FAQ

## Where can I learn more?

The following resources may be helpful:

* [Deploying SASjs Server on a VPS](https://sasapps.io/sasjs-server-on-vps)
* [Load Balancing with SASjs](https://sasapps.io/load-balancing-sasjs-server)
* Youtube [playlist](https://www.youtube.com/playlist?list=PLkepSRl0qS449OqZ1rCCVxjokBJuLBXLI)
* Github: [https://github.com/sasjs/server](https://github.com/sasjs/server)
* RawSAS [blog site](https://rawsas.com/category/sasjs-server/)


## Do I need a server?

No!  You can run SASjs Server on your laptop or computer - so long as you have a local instance of SAS.

## Will this work on SAS EBI?

Yes - just point to the sas executable in the SASHOME folder

## Will this work with SAS University Edition

No.  If you are running University Edition, or the free / online learning instance, you cannot use SASjs.  This is because there is no connectivity outside of these environments.

## Why does SAS Packages report an old version?

Because the version a session sees is whatever is in the drive's package location at the time it runs - not what the build put there.

A build ships the macros, and `sas/sasautos` on the drive is rewritten from that copy at every start. The **packages** live beside it, in `sas/sas_packages`, and that folder is the user's: `%installPackage()` writes into it, and it survives upgrades because deleting it would delete what people installed. A server that has been running since 2023 can therefore hold packages from 2023 while the binary beside them is current.

Two things to check, in this order:

1. `GET /SASjsApi/admin/diagnostics` reports the SAS_PACKAGES release this binary carries (`sasPackages.release`), because every build resolves the newest upstream tag. If that names a date you recognise as current, the binary is fine.
2. If it does, the stale copy is on the drive. List `sas/sas_packages` in Studio (or `GET /SASjsApi/drive/fileTree?_folderPath=/sas/sas_packages`), and remove the package folders you want re-installed. `%loadPackage()` re-reads whatever is there, so a package installed once stays at that version until it is replaced.

A macro that reports its own version (`%mf_getversion`, or a package's own `%<pkg>_version`) reads the file in the folder it was loaded from, which is why the answer can name a year the server was not built in.
