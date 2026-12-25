"""Forward ports through real OpenSSH between the desktop and a test server.

Everything runs in a sandbox with its own network, home and processes. No SSH
key, setting or port of the user is involved. The test needs bubblewrap, the
OpenSSH server program and the tools used by desktop.py.
"""
import contextlib
import http.client
import http.server
import os
from pathlib import Path
import pwd
import shutil
import socket
import subprocess
import sys
import threading
import time

from desktop import BIN, ROOT, click, key, type_text, wait_for, xdo
from remote_desktop import ssh_pid

HOME = Path(pwd.getpwuid(os.getuid()).pw_dir)
SSHD = Path("/tmp/sshd")


def serve(address, port, text):
    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            self.send_response(200)
            self.end_headers()
            self.wfile.write(text.encode())

        def log_message(self, *_):
            pass

    class Server(http.server.ThreadingHTTPServer):
        address_family = socket.AF_INET6 if ":" in address else socket.AF_INET

    server = Server((address, port), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()


def get(port):
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        connection.request("GET", "/")
        return connection.getresponse().read().decode()
    except (OSError, http.client.HTTPException):
        return None
    finally:
        connection.close()


def listening(port):
    out = subprocess.check_output(["ss", "-Hltn", f"sport = :{port}"], text=True)
    return [line.split()[3] for line in out.splitlines()]


def start_host(server="", client=""):
    os.umask(0o077)
    SSHD.mkdir()
    config = HOME / ".ssh"
    config.mkdir()
    for path in (SSHD / "host", config / "id_ed25519"):
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", path], check=True)
    shutil.copy(config / "id_ed25519.pub", config / "authorized_keys")
    kind, public = (SSHD / "host.pub").read_text().split()[:2]
    (config / "known_hosts").write_text(f"[127.0.0.1]:2222 {kind} {public}\n")
    (config / "config").write_text(f"Host testhost\n  HostName 127.0.0.1\n  Port 2222\n{client}")
    (SSHD / "config").write_text(
        f"Port 2222\nListenAddress 127.0.0.1\nHostKey {SSHD}/host\nPidFile none\nUsePAM no\n"
        f"StrictModes no\nPasswordAuthentication no\nKbdInteractiveAuthentication no\n{server}")
    subprocess.run(["/usr/sbin/sshd", "-f", SSHD / "config", "-E", SSHD / "log"], check=True)
    wait_for(lambda: listening(2222), "test SSH server")
    installed = HOME / ".fairedit/faird"
    installed.parent.mkdir()
    shutil.copy(BIN.with_name("faird"), installed)
    installed.chmod(0o700)


@contextlib.contextmanager
def desktop():
    project = HOME / "project"
    project.mkdir()
    (project / "notes.txt").write_text("Remote workspace\n")
    app = subprocess.Popen([str(BIN), "--ssh", "testhost", str(project)])
    windows = lambda: xdo("search", "--onlyvisible", "--pid", str(app.pid), "--class", "^Fairedit$").splitlines()
    try:
        window = wait_for(windows, "SSH window", 20)[-1]
        wait_for(lambda: "[SSH: testhost]" in xdo("getwindowname", window), "remote workspace", 25)
        xdo("windowfocus", window)
        time.sleep(0.5)
        yield app, window, windows
    finally:
        if app.poll() is None:
            app.terminate()
            app.wait(timeout=5)


def install_browser():
    """Record the address that the desktop asks the system browser to open."""
    visited = HOME / "visited"
    data = HOME / ".local/share/applications"
    data.mkdir(parents=True)
    (data / "test-browser.desktop").write_text(
        f"[Desktop Entry]\nType=Application\nName=Test\nExec=/bin/sh -c 'echo \"$0\" > {visited}' %u\n"
        "MimeType=x-scheme-handler/http;\n")
    (HOME / ".config").mkdir(exist_ok=True)
    (HOME / ".config/mimeapps.list").write_text(
        "[Default Applications]\nx-scheme-handler/http=test-browser.desktop\n")
    return visited


def capture(name):
    if os.environ.get("SCREENSHOTS"):
        subprocess.run(["import", "-window", "root", f"{os.environ['SCREENSHOTS']}/{name}.png"], check=False)


def forward(service, other="", share=None, desktop=None):
    _, window, windows = desktop
    xdo("windowfocus", window)
    key("ctrl+shift+p")
    time.sleep(0.25)
    type_text("forward a port")
    key("Return")
    time.sleep(0.4)
    if share is not None:
        key("shift+Tab", "space", "Tab")
    type_text(str(service))
    if other:
        key("Tab")
        type_text(str(other))
    key("Return")
    if share is not None:
        question = wait_for(lambda: next(iter(set(windows()) - {window}), None), "native question")
        assert not listening(other or service), "the port opened before the user answered"
        capture("question")
        xdo("windowfocus", question)
        key(*(["Tab", "Return"] if share else ["Return"]))
        wait_for(lambda: windows() == [window], "answered question")
        xdo("windowfocus", window)


def forwarding(app):
    out = subprocess.check_output(["ps", "-eo", "ppid=,args="], text=True).splitlines()
    return [line for line in out if line.split()[0] == str(app.pid) and "ClearAllForwardings=no" in line]


def test_forwards():
    start_host()
    visited = install_browser()
    serve("127.0.0.1", 5000, "service on the host")
    serve("::1", 6000, "IPv6 service on the host")
    serve("127.0.0.1", 7000, "service on this computer")
    with desktop() as state:
        app, window, windows = state
        # The host shares this network, so its own port is taken here.
        forward(5000, desktop=state)
        wait_for(lambda: get(5001) == "service on the host", "next free local port")
        assert listening(5001) == ["127.0.0.1:5001"]
        click(window, 160, 237)
        wait_for(lambda: visited.exists() and visited.read_text() == "http://127.0.0.1:5001/\n", "browser")
        forward(6000, 6100, desktop=state)
        wait_for(lambda: get(6100) == "IPv6 service on the host", "explicit local port")
        print("L forwarded IPv4 and IPv6 host services to loopback and the browser", flush=True)

        forward(7000, 9000, share=False, desktop=state)
        time.sleep(1)
        assert not listening(9000)
        key("Escape")
        forward(7000, 9000, share=True, desktop=state)
        wait_for(lambda: get(9000) == "service on this computer", "shared port")
        assert listening(9000) == ["127.0.0.1:9000"]
        capture("ports")
        print("R waited for native consent and stayed on the host's loopback", flush=True)

        os.kill(ssh_pid(app.pid), 9)
        wait_for(lambda: not any(map(listening, (5001, 6100, 9000))), "ports to close with the session")
        capture("waiting")
        wait_for(lambda: get(5001) and get(6100) and get(9000), "ports to return without another question", 20)
        assert windows() == [window] and len(forwarding(app)) == 3
        print("Ports closed with a lost session and returned with it", flush=True)

        # OpenSSH alone would keep running for this open connection.
        held = socket.create_connection(("127.0.0.1", 5001))
        click(window, 1329, 18)
        app.wait(timeout=8)
        wait_for(lambda: not any(map(listening, (5001, 6100, 9000))), "ports to close with the window")
        held.close()
        print("Closing the window stopped every forwarding connection", flush=True)


def test_public_server():
    start_host(server="GatewayPorts yes\n")
    serve("127.0.0.1", 7000, "service on this computer")
    with desktop() as state:
        forward(7000, 9000, share=True, desktop=state)
        time.sleep(2)
        capture("public")
        assert not listening(9000) and not forwarding(state[0])
        print("R refused a server that publishes shared ports", flush=True)


def test_blocked_server():
    start_host(server="AllowTcpForwarding no\n")
    serve("::1", 6000, "service on the host")
    with desktop() as state:
        forward(6000, desktop=state)
        wait_for(lambda: "127.0.0.1:6000" in listening(6000), "local listener")
        assert get(6000) is None
        wait_for(lambda: not forwarding(state[0]), "blocked port to close")
        time.sleep(0.3)
        capture("blocked")
        print("L closed when the server refused to forward", flush=True)


def test_configured_forwards():
    start_host(client="  RemoteForward 9001 localhost:7000\n")
    serve("::1", 6000, "service on the host")
    with desktop() as state:
        forward(6000, desktop=state)
        time.sleep(1.5)
        capture("configured")
        assert not listening(9001) and not forwarding(state[0]) and get(6000) is None
        print("Forwards in the user's SSH config never started", flush=True)


CASES = [test_forwards, test_public_server, test_blocked_server, test_configured_forwards]


def launch(case):
    command = ["bwrap", "--dev-bind", "/", "/", "--tmpfs", str(HOME), "--tmpfs", "/tmp", "--tmpfs", "/etc/ssh",
               "--unshare-net", "--unshare-pid", "--proc", "/proc", "--die-with-parent"]
    for path in {ROOT, BIN.parent, Path(sys.base_prefix)}:
        if path.is_relative_to(HOME) or path.is_relative_to("/tmp"):
            command += ["--ro-bind", str(path), str(path)]
    env = dict(os.environ, HOME=str(HOME), SHELL="/bin/sh", XDG_RUNTIME_DIR=str(HOME), LC_ALL="C.UTF-8",
               WEBKIT_DISABLE_DMABUF_RENDERER="1", GDK_BACKEND="x11", GDK_SCALE="1", GDK_DPI_SCALE="1", NO_AT_BRIDGE="1")
    for name in ("DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "WAYLAND_DISPLAY", "XDG_DATA_HOME", "XDG_CACHE_HOME",
                 "XDG_CONFIG_HOME", "SSH_AUTH_SOCK"):
        env.pop(name, None)
    subprocess.run(command + ["--", "xvfb-run", "-a", "-s", "-screen 0 1600x960x24 -nolisten tcp", "dbus-run-session",
                              "--", sys.executable, "-B", str(Path(__file__).resolve()), "--inside", case],
                   env=env, check=True, timeout=120)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--inside":
        next(case for case in CASES if case.__name__ == sys.argv[2])()
    else:
        for case in CASES:
            if len(sys.argv) < 2 or sys.argv[1] in case.__name__:
                launch(case.__name__)
