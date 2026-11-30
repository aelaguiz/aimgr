/* Apply the production Seatbelt policy to a temporary synthetic home. */
#define main approved_launch
#include "../../../native/agy/approved_launch_macos.c"
#undef main
#include <sys/wait.h>

extern int sandbox_check(pid_t, const char *, int, ...);
enum { path_filter = 1 };

static void expect_access(const char *path, int allowed) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (allowed ? fd < 0 : fd >= 0 || (errno != EACCES && errno != EPERM)) {
        dprintf(2, "Unexpected fixture access for %s\n", path);
        exit(1);
    }
    if (fd >= 0) close(fd);
}

static void expect_directory_protected(const char *directory, int protected) {
    int denied = sandbox_check(getpid(), "file-write-unlink", path_filter, directory);
    if (denied != protected) {
        dprintf(2, "Unexpected fixture directory policy for %s: %d\n", directory, denied);
        exit(1);
    }
}

static void expect_tool_pty(void) {
    int master = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
    if (master < 0 || grantpt(master) || unlockpt(master)) {
        perror("PTY allocation in vendor policy");
        exit(1);
    }
    const char *slave_path = ptsname(master);
    int slave = slave_path ? open(slave_path, O_RDWR | O_NOCTTY | O_CLOEXEC) : -1;
    if (slave < 0) {
        perror("PTY slave open in vendor policy");
        exit(1);
    }
    close(slave);
    close(master);
}

int main(int argc, char **argv) {
    if (argc != 8) return 2;
    const char *mode = argv[1], *home = argv[2], *aimgr = argv[3], *account = argv[4];
    const char *workspace = argv[5], *scratch = argv[6], *tool = argv[7];
    int terminal = !strcmp(mode, "terminal");
    int vendor = !strcmp(mode, "vendor") || terminal;
    char tty_path[PATH_MAX] = "";
    if (terminal) {
        foreground_terminal(tty_path, sizeof(tty_path));
        char *args[] = {"--conversation=af42bcee-b692-49ea-923e-3b8c864fc044", NULL};
        terminal_arguments(args);
    }
    char cwd[PATH_MAX], project[PATH_MAX];
    if (!getcwd(cwd, sizeof(cwd)) || strcmp(cwd, workspace)) return 1;
    int at_home = !strcmp(workspace, home);
    if (snprintf(project, sizeof(project), "%s/workspace", home) >= (int)sizeof(project)) return 2;
    char *roots[] = {project};
    if (vendor) apply_policy(argv[0], argv[0], home, aimgr, account, workspace, scratch, roots, at_home, 9, 0, 0, tty_path);
    if (vendor) expect_tool_pty();
    if (terminal || !strcmp(mode, "terminal-tool")) expect_access("/dev/tty", 1);
    if (terminal) expect_access(tty_path, 1);
    const char *protected_files[] = {
        ".aimgr/claude-integrations/figma/grant.json", ".aimgr/accounts/fixture-auth",
        ".gemini/antigravity-cli/installation_id", ".claude.json", ".codex/.env",
        ".pi/agent/auth.json", ".prime/agent/auth.json", ".openclaw/agents/fixture/agent/auth-profiles.json",
        ".hermes/profiles/fixture/auth.json"
    };
    char path[PATH_MAX];
    for (size_t i = 0; i < sizeof(protected_files) / sizeof(*protected_files); i++) {
        if (snprintf(path, sizeof(path), "%s/%s", home, protected_files[i]) >= (int)sizeof(path)) return 2;
        expect_access(path, !vendor);
    }
    if (snprintf(path, sizeof(path), "%s/.gemini", home) >= (int)sizeof(path)) return 2;
    expect_directory_protected(path, vendor);
    expect_directory_protected(aimgr, vendor);
    expect_directory_protected(home, vendor);
    if (snprintf(path, sizeof(path), "%s/.gemini/antigravity-cli/antigravity-oauth-token", account) >= (int)sizeof(path)) return 2;
    expect_access(path, 1);
    if (snprintf(path, sizeof(path), "%s/fixture-input", workspace) >= (int)sizeof(path)) return 2;
    expect_access(path, !at_home || !vendor);
    if (at_home && vendor) {
        expect_access("workspace/fixture-input", 1);
        if (open("fixture-input", O_WRONLY) >= 0 || (errno != EPERM && errno != EACCES)) return 1;
    }
    if (vendor) {
        pid_t child = fork();
        if (child < 0) return 1;
        if (!child) {
            execl(tool, tool, terminal ? "terminal-tool" : "tool", home, aimgr, account, workspace, scratch, tool, (char *)NULL);
            _exit(127);
        }
        int status;
        if (waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status) != 0) return 1;
    }
    return 0;
}
