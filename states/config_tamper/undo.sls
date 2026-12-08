{#- Config Tamper, undone: the beacon is switched off and SSH runs again.
    Apply it:  salt '<minion>' state.apply config_tamper.undo -#}
{% from "config_tamper/map.jinja" import config_tamper with context %}

# The beacon goes first, so that starting SSH is not reported as tampering.
config_tamper_beacon_off:
  beacon.absent:
    - name: config_tamper
    - save: True

config_tamper_service_on:
  service.running:
    - name: {{ config_tamper.service }}
    - enable: True
    - require:
      - beacon: config_tamper_beacon_off
