#!/bin/sh
# stands in for the adb tool: phones.txt next to $FAKE_ADB has "address serial android_id model [marketing name]"
row() { grep "^${1%:*} " "$FAKE_ADB/phones.txt"; }
case "$1" in
  version) echo "Android Debug Bridge version 1.0.41" ;;
  connect) if [ -n "$(row "$2")" ]; then echo "connected to $2"; else echo "failed to authenticate to $2"; fi ;;
  devices) echo "List of devices attached"; cat "$FAKE_ADB/usb.txt" 2>/dev/null ;;
  -s)
    r=$(row "$2"); set -- "$3" "$4" $r
    [ "$1" = get-state ] && { echo device; exit 0; }
    [ "$1" = shell ] || exit 1
    script=$(echo "$2" | sed 's/^echo \([^ ]*\) .*/\1/' | base64 -d 2>/dev/null)
    case "$script" in *'echo "aid='*) echo "aid=$5"; echo "sn=$4"; echo "make=samsung"; echo "model=$6"; shift 6; echo "mkt=$*" ;; *) exit 1 ;; esac ;;
esac
