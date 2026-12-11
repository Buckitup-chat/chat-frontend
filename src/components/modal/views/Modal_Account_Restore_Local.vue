<template>
	<div>
		<div class="_divider mt-3">
			Upload your backup file
			<InfoTooltip class="align-self-center ms-2" :content="'Upload your backup file info'" />
		</div>

		<div class="row justify-content-center gx-2 mt-3">
			<div class="col-md-20">
				<button type="button" class="btn btn-dark w-100" @click="fileInput.click()">Upload</button>
			</div>
			<input type="file" ref="fileInput" accept=".bukitup" style="height: 0px; width: 0px" @change="handleRestore" :key="fileInputKey" />
		</div>

		<template v-if="fileString && requestDecrypt">
			<div class="_divider mt-3">
				Decrypt backup
				<InfoTooltip class="align-self-center ms-2" :content="'Decrypt backup info'" />
			</div>
			<div class="_input_block w-100 px-3 mt-2 mb-2">
				<label for="password" class="form-label d-flex align-items-center">
					Password
					<InfoTooltip class="align-self-center ms-2" :content="'Password info'" />
				</label>

				<div class="d-flex">
					<form autocomplete="off" class="w-100">
						<input
							:type="showPassword ? 'text' : 'password'"
							id="password"
							v-model="password"
							class="form-control"
							placeholder="password from your backup"
							autocomplete="new-password"
							readonly
							@focus="$event.target.removeAttribute('readonly')"
						/>
					</form>

					<button class="btn btn-dark ms-2 d-flex align-items-center" @click="showPassword = !showPassword">
						<i class="bg-white" :class="[showPassword ? '_icon_eye_cross' : '_icon_eye']"> </i>
					</button>
				</div>
			</div>

			<div class="row justify-content-center gx-2 mt-3">
				<div class="col-md-20">
					<button class="btn btn-dark w-100" :disabled="!password || processing" @click="decrypt()">
						<span v-if="processing" class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
						Decrypt and restore
					</button>
				</div>
			</div>
		</template>
	</div>
</template>

<style lang="scss" scoped></style>

<script setup>
import { useBackupFile } from '@/composables/useBackupFile';
import { useRestoreAccount } from '@/composables/useRestoreAccount';

const { restore } = useRestoreAccount();
// The file is read as every backup file is (useBackupFile); restoring it is this screen's part.
const {
	fileString, requestDecrypt, password, showPassword, processing, fileInput, fileInputKey,
	handleFile: handleRestore, decrypt,
} = useBackupFile((contents) => restore(contents));
</script>
