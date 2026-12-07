{#- Custom Event App: a small sample of an app that repairs itself.

    What it sets up on a minion:
      1. a folder and a status file that says "ok" while the app is healthy
      2. a settings file that tells fix.sh where things are
      3. the custom beacon that watches the status file (beacon.sls)

    When the status file stops saying "ok", the beacon sends the event
      salt/beacon/<minion id>/custom_event_app/broken
    to the master. The reactor file /srv/reactor/custom_event_app.sls
    answers by running files/scripts/fix.sh on that minion.

    Apply it:  salt '<minion>' state.apply custom_event_app
    Try it:    on the minion, run
               echo down > /opt/custom-event-app/app.status -#}
{% from "custom_event_app/map.jinja" import custom_event_app with context %}

include:
  - custom_event_app.beacon

custom_event_app_folder:
  file.directory:
    - name: {{ custom_event_app.app_dir }}
    - mode: '0755'
    - makedirs: True

# The app's health. It is written once and then left alone, so a broken
# status stays broken until fix.sh repairs it.
custom_event_app_status:
  file.managed:
    - name: {{ custom_event_app.status_file }}
    - contents: '{{ custom_event_app.healthy_text }}'
    - mode: '0644'
    - replace: False
    - require:
      - file: custom_event_app_folder

# Where fix.sh finds the status file and its log.
custom_event_app_settings:
  file.managed:
    - name: {{ custom_event_app.config_file }}
    - source: salt://custom_event_app/files/config/settings.env.jinja
    - template: jinja
    - mode: '0644'
    - context:
        app: {{ custom_event_app | json }}
