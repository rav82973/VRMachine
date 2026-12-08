{#- File Change, undone: the beacon is switched off, so a change to
    sshd_config is no longer reported or put back. The file itself stays
    as it is.
    Apply it:  salt '<minion>' state.apply file_change.undo -#}

file_change_beacon_off:
  beacon.absent:
    - name: file_change
    - save: True
