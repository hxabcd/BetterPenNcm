"""检查原生扩展的编译产物是否符合契约：架构、DT_NEEDED、导出面。

用法：
    python native/tools/inspect_elf.py <elf-path> [--variant glibc-s|glibc-x|uclibc-a]
    （不给 --variant 时只做通用检查；变体的期望架构从 native/profiles.json 推）

判据（docs/archive/PStore式机型适配.md §8.2）：
    1. ELF class / machine 与该变体的编译目标一致
    2. DT_NEEDED 不含 libcurl* / libsqlite3* / libquickjs*（这三个都不许进依赖表）
    3. DT_NEEDED 只允许宿主基础库（libc / libpthread / libdl / libm / libgcc_s / ld-*）
    4. 导出 custom_init_jsapis，且除它之外没有别的可见符号（内部符号前缀 bridge_）
    5. SONAME 是 libjsapi_bridge.so

只依赖 Python 标准库；构建脚本（native/build.sh）编完就调它，失败即非零退出。
"""
import json
import os
import struct
import sys

# Windows 控制台/管道默认按 ANSI 代码页（cp936）编码，中文与 ✓ 会直接抛 UnicodeEncodeError
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding='utf-8', errors='replace')
    except (AttributeError, ValueError):
        pass

HERE = os.path.dirname(os.path.abspath(__file__))
PROFILES = os.path.join(os.path.dirname(HERE), 'profiles.json')

MACHINES = {3: 'x86', 40: 'ARM', 62: 'x86-64', 183: 'AArch64'}

# 宿主基础库白名单：设备只提供这些（libquickjs 由 libfalcon 导出，本 .so 不依赖它）
NEEDED_ALLOW = ('libc.so.6', 'libpthread.so.0', 'libdl.so.2', 'libm.so.6', 'libgcc_s.so.1',
                'libc.so.0', 'libdl.so.0', 'libm.so.0')
NEEDED_ALLOW_PREFIX = ('ld-linux', 'ld-uClibc', 'ld64-uClibc')

# 命中即失败：这三个库必须由运行期 dlopen / 宿主全局符号域提供，不能进 DT_NEEDED
NEEDED_FORBID = ('libcurl', 'libsqlite3', 'libquickjs')

EXPORTED_ALLOW = ('custom_init_jsapis',)

failures = []


def fail(msg):
    failures.append(msg)


def parse_args(argv):
    path = None
    variant = None
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == '--variant':
            if i + 1 >= len(argv):
                sys.exit('--variant 后面要跟变体名')
            variant = argv[i + 1]
            i += 2
            continue
        if a.startswith('--'):
            sys.exit('未知参数：%s' % a)
        if path is not None:
            sys.exit('只接受一个 ELF 路径')
        path = a
        i += 1
    if not path:
        sys.exit(__doc__)
    return path, variant


def expect_arch(variant):
    """变体的期望 (ELF class, machine) 从 profiles.json 的编译目标推，不在这里写第二份。"""
    try:
        with open(PROFILES, 'r', encoding='utf-8') as f:
            profiles = json.load(f)
    except (OSError, ValueError) as exc:
        sys.exit('读不到 %s：%s' % (PROFILES, exc))
    if variant not in profiles:
        sys.exit('未知变体 %r；可用：%s' % (variant, ' / '.join(sorted(profiles))))
    prof = profiles[variant]
    target = '%s %s' % (prof.get('target') or '', prof.get('toolchain') or '')
    if not target.strip():
        sys.exit('profiles.json 的 %s 既没有 target 也没有 toolchain' % variant)
    if 'aarch64' in target:
        return 2, 183
    if 'arm' in target:
        return 1, 40
    sys.exit('profiles.json 的 %s 目标串认不出架构：%r' % (variant, target))


def elf_ident(path):
    """只读 ELF 头 → (class 位数, e_machine)。给 scripts/stage_abi.py 这类「只要架构」的调用方复用，
    别在别处再写第二份 ELF 头解析。不是 ELF / 截断 → (None, None)。"""
    try:
        with open(path, 'rb') as fh:
            head = fh.read(20)
    except OSError:
        return None, None
    if len(head) < 20 or head[:4] != b'\x7fELF' or head[4] not in (1, 2) or head[5] != 1:
        return None, None
    (machine,) = struct.unpack_from('<H', head, 18)
    return (64 if head[4] == 2 else 32), machine


def infer_variant(path):
    """不给 --variant 时从路径里的 native/prebuilt/<variant>/ 推：这样 §8.2 那条不带参数的命令
    也照样校验架构，不会因为漏一个参数就退化成「只做通用检查」。"""
    parts = os.path.realpath(path).replace('\\', '/').split('/')
    for seg in reversed(parts[:-1]):
        if seg in ('glibc-s', 'glibc-x', 'uclibc-a'):
            return seg
    return None


def needed_ok(name):
    if name in NEEDED_ALLOW:
        return 'allow', ''
    for pre in NEEDED_ALLOW_PREFIX:
        if name.startswith(pre):
            return 'allow', ''
    for pre in NEEDED_FORBID:
        if name.startswith(pre):
            return 'forbid', '%s 不许进 DT_NEEDED（运行期 dlopen / 宿主全局符号域提供）' % name
    return 'unknown', '%s 不在宿主基础库白名单里' % name


def main(argv):
    path, variant = parse_args(argv)
    if not variant:
        variant = infer_variant(path)
    with open(path, 'rb') as fh:
        data = fh.read()

    print('file    = %s (%d B)' % (path, len(data)))
    if data[:4] != b'\x7fELF':
        sys.exit('not ELF')
    ei_class = data[4]
    ei_data = data[5]
    if ei_class not in (1, 2) or ei_data != 1:
        sys.exit('unsupported ELF class/data: %d/%d' % (ei_class, ei_data))
    is64 = ei_class == 2

    if is64:
        (e_type, e_machine, e_version, e_entry, e_phoff, e_shoff, e_flags,
         e_ehsize, e_phentsize, e_phnum, e_shentsize, e_shnum, e_shstrndx) = \
            struct.unpack_from('<HHIQQQIHHHHHH', data, 16)
        sh_fmt = '<IIQQQQIIQQ'
    else:
        (e_type, e_machine, e_version, e_entry, e_phoff, e_shoff, e_flags,
         e_ehsize, e_phentsize, e_phnum, e_shentsize, e_shnum, e_shstrndx) = \
            struct.unpack_from('<HHIIIIIHHHHHH', data, 16)
        sh_fmt = '<IIIIIIIIII'

    print('class   = ELF%s' % ('64' if is64 else '32'))
    print('machine = %s (%d)' % (MACHINES.get(e_machine, '?'), e_machine))
    print('type    = %d (3=DYN/shared)' % e_type)
    print('flags   = 0x%x' % e_flags)

    if e_type != 3:
        fail('不是 DYN/shared（e_type=%d）' % e_type)
    if variant:
        want_class, want_machine = expect_arch(variant)
        print('variant = %s（期望 ELF%s / %s）'
              % (variant, want_class * 32, MACHINES[want_machine]))
        if ei_class != want_class:
            fail('ELF class 是 %d，%s 要求 %d' % (ei_class, variant, want_class))
        if e_machine != want_machine:
            fail('machine 是 %s(%d)，%s 要求 %s(%d)'
                 % (MACHINES.get(e_machine, '?'), e_machine, variant,
                    MACHINES[want_machine], want_machine))

    # ---- section headers ----
    shdrs = []
    for i in range(e_shnum):
        off = e_shoff + i * e_shentsize
        shdrs.append(struct.unpack_from(sh_fmt, data, off))
    shstr = shdrs[e_shstrndx]
    shstr_off, shstr_size = shstr[4], shstr[5]

    def shname(entry):
        o = shstr_off + entry[0]
        end = data.index(b'\0', o)
        return data[o:end].decode('utf-8', 'replace')

    sections = {}
    for sh in shdrs:
        sections[shname(sh)] = sh

    if '.dynamic' not in sections:
        sys.exit('no .dynamic')
    dyn_sh = sections['.dynamic']
    dynstr_sh = sections['.dynstr']
    strtab = data[dynstr_sh[4]:dynstr_sh[4] + dynstr_sh[5]]

    def dstr(v):
        end = strtab.index(b'\0', v)
        return strtab[v:end].decode('utf-8', 'replace')

    # ---- .dynamic → NEEDED / SONAME ----
    dyn_entries = []
    off = dyn_sh[4]
    ent = 16 if is64 else 8
    while True:
        tag, val = struct.unpack_from('<qQ' if is64 else '<iI', data, off)
        off += ent
        if tag == 0:
            break
        dyn_entries.append((tag, val))

    print('--- dynamic ---')
    needed = []
    soname = ''
    for tag, val in dyn_entries:
        if tag == 1:
            needed.append(dstr(val))
            print('  NEEDED   %s' % needed[-1])
        elif tag == 14:
            soname = dstr(val)
            print('  SONAME   %s' % soname)

    if not needed:
        print('  (无 NEEDED)')
    for name in needed:
        kind, why = needed_ok(name)
        if kind != 'allow':
            fail(why)
    if soname != 'libjsapi_bridge.so':
        fail('SONAME 是 %r，应为 libjsapi_bridge.so' % soname)

    # glibc 版本需求：uClibc 产物没有 .gnu.version_r，缺它不算错
    print('--- glibc version requirements ---')
    if '.gnu.version_r' not in sections:
        print('  (none；uClibc 与 musl 产物正常如此)')
    else:
        ver = sections['.gnu.version_r']
        try:
            off = ver[4]
            end = off + ver[5]
            vers = set()
            guard = 0
            while guard < 64 and off + 16 <= end:
                vn_file, vn_aux, vn_next = struct.unpack_from('<IHI', data, off + 4)
                print('  file: %s' % dstr(vn_file))
                ao = off + vn_aux
                inner = 0
                while inner < 256 and ao + 16 <= end:
                    vna_hash, vna_flags, vna_other, vna_name, vna_next = \
                        struct.unpack_from('<IHHII', data, ao)
                    vers.add(dstr(vna_name))
                    if vna_next == 0:
                        break
                    ao += vna_next
                    inner += 1
                if vn_next == 0:
                    break
                off += vn_next
                guard += 1
            print('  versions: %s' % ', '.join(sorted(vers)))
        except (struct.error, ValueError) as exc:
            print('  (verneed parse aborted: %s)' % exc)

    # ---- .dynsym ----
    dynsym_sh = sections['.dynsym']
    ent = dynsym_sh[9]
    count = dynsym_sh[5] // ent
    defined = []
    undefined = []
    for i in range(count):
        off = dynsym_sh[4] + i * ent
        if is64:
            st_name, st_info, st_other, st_shndx, st_value, st_size = \
                struct.unpack_from('<IBBHQQ', data, off)
        else:
            st_name, st_value, st_size, st_info, st_other, st_shndx = \
                struct.unpack_from('<IIIBBH', data, off)
        if st_shndx == 0:
            undefined.append(dstr(st_name))
            continue
        name = dstr(st_name)
        if name:
            defined.append(name)
    defined = sorted(set(defined))

    def brief(names, limit=8):
        """长名单只列前几项，免得一个错文件刷满整屏。"""
        if len(names) <= limit:
            return ', '.join(names)
        return '%s …（共 %d 个）' % (', '.join(names[:limit]), len(names))

    print('--- dynamic symbols (defined) ---')
    print('  ' + brief(defined, 20) if defined else '  (none)')
    if 'custom_init_jsapis' not in defined:
        fail('没有导出 custom_init_jsapis（宿主找不到入口）')
    leaked = [n for n in defined if n.startswith('bridge_')]
    if leaked:
        fail('内部符号泄漏：%s' % brief(leaked))
    unexpected = [n for n in defined
                  if n not in EXPORTED_ALLOW and not n.startswith('_')]
    if unexpected:
        fail('导出面超出 custom_init_jsapis：%s' % brief(unexpected))

    js_undef = [n for n in undefined if n.startswith('JS_')]
    print('--- 未定义符号 ---')
    print('  JS_* 未定义 %d 个（由宿主进程的全局符号域解析，本 .so 不链接 libquickjs）'
          % len(js_undef))
    if js_undef and 'JS_NewObject' not in js_undef:
        fail('JS_* 未定义符号里没有 JS_NewObject，看起来没用到 libquickjs')

    print('--- 结论 ---')
    if failures:
        for msg in failures:
            print('  ✗ %s' % msg)
        return 1
    print('  ✓ 全部通过')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
