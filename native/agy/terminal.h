#define TOOL_PERMISSIONS "--dangerously-skip-permissions"
#define TOOL_SANDBOX "--sandbox=false"

/* GEMINI_API_KEY is staged only for a Gemini API key account. Google's client
 * reads the key from its environment and nowhere else. */
static void restore_terminal_environment(char **input,int tools) {
    const char *terminal[]={"TERM=","COLORTERM=","LANG=","LC_ALL=","LC_CTYPE=","NO_COLOR=","GEMINI_API_KEY=",NULL};
    const char *tool[]={"PATH=","ZDOTDIR=","BASH_ENV=","JETSKI_MCP_ENV_RESTORE_PREFIX=","JETSKI_MCP_ENV_RESTORE_VARS=",
        "AIMGR_AGY_TOOL_",NULL};
    char **output=input;
    for (char **entry=input;*entry;entry++) {
        int allowed=0;
        for (int i=0;terminal[i];i++) if (!strncmp(*entry,terminal[i],strlen(terminal[i]))) allowed=1;
        if (tools) for (int i=0;tool[i];i++) if (!strncmp(*entry,tool[i],strlen(tool[i]))) allowed=1;
        if (allowed) *output++=*entry;
    }
    *output=NULL;
    environ=input;
}

/* The interactive entry accepts, once each and in any order, an exact
 * conversation UUID and this session's model, effort and mode names.
 * Other operations keep their own stdio. */
static void terminal_arguments(char **args) {
    const char *flags[] = {"--conversation=", "--model=", "--effort=", "--mode="};
    int seen[4] = {0};
    for (; *args; args++) {
        size_t flag = 0;
        while (flag < 4 && strncmp(*args, flags[flag], strlen(flags[flag]))) flag++;
        if (flag == 4 || seen[flag]++) fail("terminal arguments");
        const char *value = *args + strlen(flags[flag]);
        if (flag) {
            if (!*value || value[strspn(value, "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ._-")])
                fail("terminal arguments");
            continue;
        }
        if (strlen(value) != 36) fail("conversation ID");
        for (int i = 0; i < 36; i++) {
            if (i == 8 || i == 13 || i == 18 || i == 23) {
                if (value[i] != '-') fail("conversation ID");
            } else if (!strchr("0123456789abcdef", value[i])) fail("conversation ID");
        }
    }
}

static void foreground_terminal(char *name, size_t size) {
    struct stat input, output;
    if (tcgetpgrp(STDIN_FILENO) != getpgrp() || ttyname_r(STDIN_FILENO, name, size) ||
        fstat(STDIN_FILENO, &input) || !S_ISCHR(input.st_mode)) fail("foreground terminal");
    for (int fd = STDOUT_FILENO; fd <= STDERR_FILENO; fd++) {
        if (!isatty(fd) || fstat(fd, &output) || !S_ISCHR(output.st_mode) ||
            output.st_rdev != input.st_rdev) fail("terminal streams");
    }
}
