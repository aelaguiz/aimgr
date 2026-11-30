#define TOOL_PERMISSIONS "--dangerously-skip-permissions"
#define TOOL_SANDBOX "--sandbox=false"

static int tool_arguments(char **args) {
    return args[0] && args[1] && !strcmp(args[0],TOOL_PERMISSIONS) && !strcmp(args[1],TOOL_SANDBOX);
}

static void restore_terminal_environment(char **input,int tools) {
    const char *terminal[]={"TERM=","COLORTERM=","LANG=","LC_ALL=","LC_CTYPE=","NO_COLOR=",NULL};
    const char *tool[]={"PATH=","SHELL=","JETSKI_MCP_ENV_RESTORE_PREFIX=","JETSKI_MCP_ENV_RESTORE_VARS=",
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

/* The interactive entry accepts the fixed tool flags and an optional exact
 * conversation UUID. Other operations keep their own stdio. */
static void terminal_arguments(char **args) {
    if (tool_arguments(args)) args+=2;
    if (!*args) return;
    if (args[1] || strncmp(*args, "--conversation=", 15)) fail("terminal arguments");
    const char *id = *args + 15;
    if (strlen(id) != 36) fail("conversation ID");
    for (int i = 0; i < 36; i++) {
        if (i == 8 || i == 13 || i == 18 || i == 23) {
            if (id[i] != '-') fail("conversation ID");
        } else if (!strchr("0123456789abcdef", id[i])) fail("conversation ID");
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
