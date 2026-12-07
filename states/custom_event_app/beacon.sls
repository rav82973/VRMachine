{#- Switches the custom beacon "custom_event_app" on.
    Its Python lives on the master in /srv/salt/_beacons/custom_event_app.py.
    The first state fetches it, so this also works on a minion that has
    never seen the module.
    The minion then sends events with the tags
      salt/beacon/<minion id>/custom_event_app/broken
      salt/beacon/<minion id>/custom_event_app/recovered -#}
{% from "custom_event_app/map.jinja" import custom_event_app with context %}

beacon_custom_event_app_module:
  saltutil.sync_beacons:
    - saltenv: base

beacon_custom_event_app:
  beacon.present:
    - name: custom_event_app
    - save: True
    - status_file: {{ custom_event_app.status_file }}
    - healthy_text: '{{ custom_event_app.healthy_text }}'
    - interval: {{ custom_event_app.check_every }}
    - require:
      - saltutil: beacon_custom_event_app_module
