"""Keep a Windows restricted token on the ACL of its own temporary children."""
import os
import sys


def _configure():
    root = os.environ.get("DSH_ACP_TEMP")
    if not root or os.name != "nt" or sys.version_info < (3, 13):
        return
    import ctypes
    # GetCurrentProcessToken() is a Windows pseudo-handle. Native unrestricted
    # Python processes, including ordinary terminals, keep standard semantics.
    if not ctypes.windll.advapi32.IsTokenRestricted(ctypes.c_void_p(-4)):
        return
    # Both tempfile and pathlib (including pytest's nested tmp_path factory)
    # call os.mkdir. Python 3.13 sets an owner-only DACL for mode 0700 that
    # drops the restricted SID. Inherit only inside this launch's scratch tree.
    native_mkdir = os.mkdir
    scratch = os.path.normcase(os.path.realpath(root)) + os.sep

    def mkdir(path, mode=0o777, *, dir_fd=None):
        if mode == 0o700 and dir_fd is None:
            path = os.fspath(path)
            parent = os.path.dirname(os.path.abspath(os.fsdecode(path)))
            try:
                resolved = os.path.realpath(parent, strict=True)
            except OSError:
                pass  # Let native mkdir report the original filesystem error.
            else:
                if (os.path.normcase(resolved) + os.sep).startswith(scratch):
                    return native_mkdir(path)
        return native_mkdir(path, mode, dir_fd=dir_fd)

    os.mkdir = mkdir


_configure()
del _configure
