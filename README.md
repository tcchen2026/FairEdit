# FairEdit

**A text editor for local files and remote Linux machines.**

I love Monaco, the editor behind VS Code. I wanted to use it over SSH
without having to trust every server with my laptop. So I built FairEdit.

[Get started on Windows, macOS or Linux](https://github.com/tcchen2026/FairEdit/releases/latest) ·
[Install on iPad from source](ipad/README.md) ·
[Connect over SSH](GUIDE.md#connect-over-ssh) · [Architecture](ARCHITECTURE.md)

<picture>
  <source media="(prefers-reduced-motion: reduce)" srcset="docs/desktop.png">
  <img src="docs/fairedit.webp" alt="Editing code and running tests in FairEdit’s integrated terminal">
</picture>

## Why FairEdit?

- **Safe SSH workspaces** — Connecting to a server shouldn’t let that server
  run arbitrary code on your computer. ([Some editors are surprisingly generous with your computer.](https://news.ycombinator.com/item?id=42979467))
- **Persistent terminals** — Give your coding agent a tab and run tests
  below your code. Reconnect after a Wi-Fi drop or
  [continue on another device](GUIDE.md#continue-on-another-device) using the same Linux account.
- **Large files over SSH** — Read the last page of a gigabyte log without
  downloading the whole file. Follow new output as it arrives.
- **No plugins** — Project search, Git history, diffs and Markdown previews
  are built in.

## License

FairEdit is licensed under the [Apache License 2.0](LICENSE).
[Third-party components](GUIDE.md#source-and-notices) retain their own licenses.
