// What an app may ask of the console host (see host.ts).
extern TsnV __tsn2_host_frame(TsnV fn);
extern TsnV __tsn2_host_submit(TsnV channel, TsnV data, TsnV count);
extern TsnV __tsn2_host_receive(TsnV channel, TsnV into);
extern TsnV __tsn2_host_load(TsnV name, TsnV into);
extern TsnV __tsn2_host_size(TsnV name);
extern TsnV __tsn2_host_file(TsnV name);
extern TsnV __tsn2_host_log(TsnV text);
