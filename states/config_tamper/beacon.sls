{#- Switches the beacon "config_tamper" on. It is Salt's own "service"
    beacon under a name of its own (beacon_module), so it does not clash
    with another service beacon on the same minion.
    onchangeonly: an event is sent when the service starts or stops, not
    on every check.
    The minion then sends events with the tag
      salt/beacon/<minion id>/config_tamper/<service name> -#}
{% from "config_tamper/map.jinja" import config_tamper with context %}

beacon_config_tamper:
  beacon.present:
    - name: config_tamper
    - save: True
    - beacon_module: service
    - services:
        {{ config_tamper.service }}:
          onchangeonly: True
    - interval: {{ config_tamper.check_every }}
