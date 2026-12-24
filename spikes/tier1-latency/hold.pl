# Holds the first open, by a program named find, of a child of the directory $dir while @cmd runs,
# then lets it go. Every other open goes at once, those of @cmd among them.
use strict; use warnings; use POSIX ();
my ($dir, $ready, @cmd) = @ARGV;
my $arm = ((POSIX::uname())[4] eq "aarch64");
my ($INIT, $MARK) = $arm ? (262, 263) : (300, 301);
my $fd = syscall($INIT, 0x05, 0);                       # FAN_CLASS_CONTENT | FAN_CLOEXEC
die "fanotify_init: $!\n" if $fd < 0;
my $mask = 0x00010000 | 0x40000000 | 0x08000000;        # OPEN_PERM | ONDIR | EVENT_ON_CHILD
my $p = "$dir\0";
die "fanotify_mark: $!\n" if syscall($MARK, $fd, 1, $mask, -100, $p) < 0;
open(my $r, ">", $ready) or die; print $r "ready\n"; close $r;
open(my $f, "+<&=", $fd) or die "fdopen: $!\n";
my ($done, $held, $child) = (0, undef, 0); $| = 1;
sub allow { my $e = shift; syswrite($f, pack("lL", $e, 1)); POSIX::close($e); }
while (1) {
  my $rin = ""; vec($rin, $fd, 1) = 1;
  my $n = select($rin, undef, undef, 0.05);
  if ($child && waitpid($child, POSIX::WNOHANG()) == $child) {
    print "the command ended with ", $? >> 8, "\n"; $child = 0; allow($held);
  }
  next if $n < 1;
  sysread($f, my $buf, 4096) or last;
  while (length $buf >= 24) {
    my ($len, $v, $res, $ml, $m, $efd, $pid) = unpack("LCCSQll", $buf);
    $buf = substr($buf, $len);
    my $path = readlink("/proc/self/fd/$efd") // "";
    my $comm = ""; if (open(my $c, "<", "/proc/$pid/comm")) { $comm = <$c> // ""; chomp $comm; }
    if (!$done && $comm eq "find" && $path ne $dir) {
      $done = 1; $held = $efd; print "held $path\n";
      $child = fork(); if (!$child) { { no warnings; exec @cmd; } POSIX::_exit(127); }
    } else { allow($efd); }
  }
}
