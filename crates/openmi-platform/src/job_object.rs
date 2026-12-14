//! Process-group and Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) management.
//!
//! Ensures spawned shells, hooks, background tasks, MCP servers, and ConPTY children
//! never flash console windows on Windows (`CREATE_NO_WINDOW`) and deterministically
//! terminate their entire descendant process tree on cancel, timeout, or drop.

use std::io;
use thiserror::Error;
use tokio::process::{Child, Command};

/// Win32 process creation flag that suppresses flashing console windows for child processes.
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Errors returned by [`JobObject`] lifecycle operations.
#[derive(Debug, Error)]
pub enum JobError {
    #[error("failed to create job object: {0}")]
    CreateFailed(#[source] io::Error),

    #[error("failed to configure job object limits: {0}")]
    ConfigureFailed(#[source] io::Error),

    #[error("failed to open/assign process {pid} to job object: {source}")]
    AssignFailed {
        pid: u32,
        #[source]
        source: io::Error,
    },

    #[error("failed to terminate job object: {0}")]
    TerminateFailed(#[source] io::Error),
}

/// RAII handle for a Windows Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
///
/// On non-Windows platforms, tracks assigned PIDs and sends `SIGKILL` to their process groups
/// and PIDs when terminated or dropped.
pub struct JobObject {
    #[cfg(windows)]
    handle: windows_sys::Win32::Foundation::HANDLE,
    #[cfg(not(windows))]
    pids: std::sync::Mutex<Vec<u32>>,
}

// SAFETY: Windows Job Object handles are kernel objects safe to send/share across threads
// when operations only invoke thread-safe Win32 Job Object APIs and CloseHandle runs once in Drop.
#[cfg(windows)]
unsafe impl Send for JobObject {}
#[cfg(windows)]
unsafe impl Sync for JobObject {}

impl JobObject {
    /// Creates a new Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
    pub fn new() -> Result<Self, JobError> {
        #[cfg(windows)]
        {
            use std::mem::{size_of, zeroed};
            use std::ptr;
            use windows_sys::Win32::Foundation::CloseHandle;
            use windows_sys::Win32::System::JobObjects::{
                CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            };

            // SAFETY: Anonymous job object with default security attributes.
            let handle = unsafe { CreateJobObjectW(ptr::null(), ptr::null()) };
            if handle.is_null() {
                return Err(JobError::CreateFailed(io::Error::last_os_error()));
            }

            // SAFETY: Plain-old-data Win32 struct zero-initialized before setting LimitFlags.
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            // SAFETY: `handle` is valid and `info` matches `JobObjectExtendedLimitInformation`.
            let ok = unsafe {
                SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };

            if ok == 0 {
                let err = io::Error::last_os_error();
                // SAFETY: Clean up handle on configuration failure.
                unsafe {
                    CloseHandle(handle);
                }
                return Err(JobError::ConfigureFailed(err));
            }

            Ok(Self { handle })
        }

        #[cfg(not(windows))]
        {
            Ok(Self {
                pids: std::sync::Mutex::new(Vec::new()),
            })
        }
    }

    /// Assigns the process with OS identifier `pid` to this Job Object.
    pub fn assign_pid(&self, pid: u32) -> Result<(), JobError> {
        #[cfg(windows)]
        {
            use windows_sys::Win32::Foundation::CloseHandle;
            use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
            use windows_sys::Win32::System::Threading::{
                OpenProcess, PROCESS_SET_QUOTA, PROCESS_TERMINATE,
            };

            // SAFETY: Standard Win32 OpenProcess with minimal required rights for job assignment.
            let proc_handle = unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid) };
            if proc_handle.is_null() {
                return Err(JobError::AssignFailed {
                    pid,
                    source: io::Error::last_os_error(),
                });
            }

            // SAFETY: Both `self.handle` and `proc_handle` are valid Win32 handles.
            let ok = unsafe { AssignProcessToJobObject(self.handle, proc_handle) };
            let err = if ok == 0 {
                Some(io::Error::last_os_error())
            } else {
                None
            };
            // SAFETY: Close temporary process handle regardless of assignment outcome.
            unsafe {
                CloseHandle(proc_handle);
            }

            if let Some(source) = err {
                return Err(JobError::AssignFailed { pid, source });
            }
            Ok(())
        }

        #[cfg(not(windows))]
        {
            let mut guard = self.pids.lock().unwrap_or_else(|e| e.into_inner());
            if !guard.contains(&pid) {
                guard.push(pid);
            }
            Ok(())
        }
    }

    /// Immediately terminates every process assigned to this Job Object and their children.
    pub fn terminate(&self, exit_code: u32) -> Result<(), JobError> {
        #[cfg(windows)]
        {
            use windows_sys::Win32::System::JobObjects::TerminateJobObject;

            // SAFETY: `self.handle` is a valid Job Object handle.
            let ok = unsafe { TerminateJobObject(self.handle, exit_code) };
            if ok == 0 {
                return Err(JobError::TerminateFailed(io::Error::last_os_error()));
            }
            Ok(())
        }

        #[cfg(not(windows))]
        {
            let _ = exit_code;
            let pids: Vec<u32> = {
                let mut guard = self.pids.lock().unwrap_or_else(|e| e.into_inner());
                std::mem::take(&mut *guard)
            };
            for pid in pids {
                kill_process_group_pid(pid);
                #[cfg(unix)]
                if pid > 0 && pid <= i32::MAX as u32 {
                    // SAFETY: Validated positive PID.
                    unsafe {
                        let _ = libc::kill(pid as libc::pid_t, libc::SIGKILL);
                    }
                }
            }
            Ok(())
        }
    }
}

impl Drop for JobObject {
    fn drop(&mut self) {
        #[cfg(windows)]
        {
            use windows_sys::Win32::Foundation::CloseHandle;
            // SAFETY: Closing the handle triggers `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
            unsafe {
                CloseHandle(self.handle);
            }
        }

        #[cfg(not(windows))]
        {
            let _ = self.terminate(1);
        }
    }
}

/// Configure a `tokio::process::Command` so its spawned child and any grandchildren
/// can be cleanly terminated together on cancellation and never flash console windows on Windows.
pub fn configure_process_group(cmd: &mut Command) {
    #[cfg(unix)]
    {
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
}

/// Best-effort helper to create a [`JobObject`] and bind a spawned child process to it.
/// Keeping the returned `JobObject` alive until the child finishes ensures grandchildren
/// are terminated if the handle is dropped or explicitly terminated.
pub fn attach_child_to_job(child: &Child) -> Option<JobObject> {
    let pid = child.id()?;
    let job = JobObject::new().ok()?;
    let _ = job.assign_pid(pid);
    Some(job)
}

/// Terminate a child process and its entire process group / descendant tree.
pub async fn kill_process_tree(child: &mut Child) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        if let Some(pid) = child.id() {
            kill_process_group_pid(pid);
        }
    }
    let _ = child.kill().await;
    let _ = child.wait().await;
    Ok(())
}

/// Best-effort termination of a Unix process group by leader PID (no-op on non-Unix).
pub fn kill_process_group_pid(pid: u32) {
    #[cfg(unix)]
    {
        if pid == 0 || pid > i32::MAX as u32 {
            return;
        }
        // SAFETY: sending SIGKILL to the process group (-pgid) created via process_group(0).
        unsafe {
            libc::kill(-(pid as libc::pid_t), libc::SIGKILL);
        }
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[tokio::test]
    async fn kill_process_tree_stops_running_child() {
        let mut cmd = if cfg!(windows) {
            let mut c = Command::new("cmd");
            c.args(["/C", "ping -n 10 127.0.0.1 >nul"]);
            c
        } else {
            let mut c = Command::new("sh");
            c.args(["-c", "sleep 30"]);
            c
        };

        configure_process_group(&mut cmd);
        let mut child = cmd.spawn().expect("spawn sleep");
        let job = attach_child_to_job(&child);
        if let Some(j) = &job {
            let _ = j.terminate(1);
        }
        kill_process_tree(&mut child).await.unwrap();
        assert!(child.try_wait().unwrap().is_some());
    }

    #[test]
    fn job_object_terminates_assigned_child_on_drop() {
        let job = JobObject::new().expect("create job object");

        #[cfg(windows)]
        let mut child = std::process::Command::new("cmd")
            .args(["/C", "ping -n 30 127.0.0.1 >nul"])
            .spawn()
            .expect("spawn sleep");

        #[cfg(not(windows))]
        let mut child = std::process::Command::new("sleep")
            .arg("30")
            .spawn()
            .expect("spawn sleep");

        job.assign_pid(child.id()).expect("assign child to job");
        drop(job);

        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            if child.try_wait().expect("try_wait").is_some() {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "child process was not terminated after JobObject drop"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
    }

    #[test]
    fn create_no_window_constant_matches_win32_spec() {
        assert_eq!(CREATE_NO_WINDOW, 0x0800_0000);
    }
}
