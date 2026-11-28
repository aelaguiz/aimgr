/* The interactive entry accepts only the caller's foreground terminal, and an
 * optional exact conversation UUID. Other operations keep their own stdio. */
static void terminal_arguments(char **args) {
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
