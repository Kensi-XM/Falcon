# Opens Falcon's encrypted data on the board after a reboot and starts Falcon.
# Asks for the DISK password (typed straight into the board, never stored).
#
#   .\deploy\unlock.ps1
param([string]$Target = 'root@192.168.2.106')

ssh -t $Target falcon-unlock
